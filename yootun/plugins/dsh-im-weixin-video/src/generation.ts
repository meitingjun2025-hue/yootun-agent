/**
 * 微信视频生成的宿主协调器：真实确认、冻结占用、受控上传与创建、后台轮询与
 * 终态交付全部由插件持有。模型通过新入口工具表达意图，程序核对资格、记账并
 * 执行；重复确认返回原意图，派发后不明结果停止自动写入。
 * @module
 */
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ImBinding, ImSessionRecord } from '@deepseek-ai/dsh-im'
import type { ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type { GenerationTargetConfig, ResolvedWait, ToolsConfig } from './config.ts'
import { resolvedWaitOf } from './config.ts'
import { MediaWorkflowError } from './errors.ts'
import {
  canonicalCreationErrorCodeOf,
  createFailureReply,
  isIdempotencyOutcomeCode,
  isZeroSideEffectRejection,
} from './failure-reasons.ts'
import {
  DeliveryLedger,
  deliveredOf,
  type DeliveryHost,
  type DeliveryIdentity,
  type DeliveryPartSink,
  type PartOutcome,
} from './delivery.ts'
export type { DeliveryHost }
export { deliveredOf }
import {
  ArrivalLedger,
  type ArrivalRecord,
} from './intake.ts'
import {
  OperationStore,
  ownershipMatchesOf,
  payloadDigestOf,
  sendOperationIdOf,
  sessionOwnershipOf,
  type BeginOperationInput,
  type DeliveryPartKind,
  type FrozenRequest,
  type FrozenSpec,
  type OperationPersister,
  type OperationRecord,
  type PollBudget,
} from './operation-store.ts'
import { SupervisedPoller, videoOutputOf, type MediaTaskView, type PollClock } from './polling.ts'
import { recoveryVerdictOf } from './recovery.ts'
import { proactivelyResumableOf } from './startup.ts'
import { DraftBook, frozenSpecOf } from './draft.ts'
import type { DraftPersister } from './draft-store.ts'
import { WeixinVideoDraftRuntime } from './draft-runtime.ts'
import { LatencyObserver, LatencyScenes, type LatencySink } from './timing.ts'
import {
  DUPLICATE_CONFIRM_TEXT,
  generatingNoticeText,
  MEDIA_RESEND_REQUIRED_TEXT,
  NOTICE_UNDELIVERED_TEXT,
  originalVideoLinkText,
  POLL_LIMIT_TEXT,
  progressText,
  STILL_RUNNING_TEXT,
  SUBMISSION_UNCERTAIN_TEXT,
  taskTerminalText,
  UPLOAD_RETRY_TEXT,
  UPLOADER_NOT_CONFIGURED_TEXT,
  videoLinkFallbackText,
  videoReceiptText,
  VIDEO_UNAVAILABLE_TEXT,
} from './replies.ts'
import { currentBotIdOf } from './tools.ts'
import type { StagingIndex } from './stage.ts'
import { inspectStagedSelection, uploadVerifiedStaged, type InspectedStagedSelection, type InvalidStagedMedia, type StagedUploadExpectation, type VerifiedStagedMedia } from './upload.ts'
import type { TosPutOptions } from './tos-shared.ts'
import { isJsonObject } from './json.ts'

/** 内部视频创建工具的 MCP 公共名。 */
export const INNER_CREATE_TOOL = 'mcp__yootun-agent__yootun_video_task_create'
/** 内部任务查询工具的 MCP 公共名。 */
export const INNER_GET_TOOL = 'mcp__yootun-agent__yootun_media_task_get'

/** 受内部许可管控的工具集合；专用 preset 内模型直调被拒绝。 */
export const PERMITTED_INNER_TOOLS: readonly string[] = Object.freeze([INNER_CREATE_TOOL, INNER_GET_TOOL])

/**
 * 内部一次性调用许可：宿主为每次内部 MCP 调用签发，绑定会话、工具名与参数
 * 摘要；`verify` 一次性消费，许可不留存在工具实参里。
 */
export class OperationPermits {
  readonly #live = new Map<string, { readonly toolName: string; readonly sessionId: string; readonly argsDigest: string }>()

  /**
   * 签发一次内部调用许可。
   * @param callId - 内层调用 id。
   * @param toolName - 目标工具公共名。
   * @param sessionId - 原会话 id。
   * @param argsDigest - 精确参数摘要。
   * @returns nothing。
   */
  issue(callId: string, toolName: string, sessionId: string, argsDigest: string): void {
    this.#live.set(callId, { toolName, sessionId, argsDigest })
  }

  /**
   * 只读核对一个许可是否存在且匹配；不消费。审批判定用它区分「有效内部调用」
   * 与「无许可直调」。
   * @param callId - 内层调用 id。
   * @param toolName - 目标工具公共名。
   * @param sessionId - 会话 id。
   * @param argsDigest - 参数摘要。
   * @returns 存在且匹配时为 true。
   */
  hasLive(callId: string | undefined, toolName: string, sessionId: string, argsDigest?: string): boolean {
    if (callId === undefined) return false
    const permit = this.#live.get(callId)
    if (permit === undefined) return false
    if (permit.toolName !== toolName || permit.sessionId !== sessionId) return false
    return argsDigest === undefined || permit.argsDigest === argsDigest
  }

  /**
   * 校验并一次性消费一个许可；取消、卸载后许可全部失效。
   * @param callId - 内层调用 id。
   * @param toolName - 目标工具公共名。
   * @param sessionId - 会话 id。
   * @param argsDigest - 参数摘要。
   * @returns 有效时为 true，并已消费。
   */
  verify(callId: string, toolName: string, sessionId: string, argsDigest: string): boolean {
    const permit = this.#live.get(callId)
    if (permit === undefined) return false
    this.#live.delete(callId)
    return permit.toolName === toolName && permit.sessionId === sessionId && permit.argsDigest === argsDigest
  }

  /**
   * 撤销全部未用许可；卸载时调用。
   */
  revokeAll(): void {
    this.#live.clear()
  }

  /**
   * 撤销一个会话的全部未用许可；该会话重置、执行面注销或被替换时调用，
   * 其他会话的许可不受影响。
   * @param sessionId - 托管会话 id。
   * @returns nothing。
   */
  revokeSession(sessionId: string): void {
    for (const [callId, permit] of this.#live) {
      if (permit.sessionId === sessionId) this.#live.delete(callId)
    }
  }

  /**
   * 撤销一个未用许可；执行面返回后调用。guard 已消费的许可删除是幂等的，
   * 异常路径留下的许可不会残留到下一次调用。
   * @param callId - 内层调用 id。
   * @returns nothing。
   */
  revoke(callId: string): void {
    this.#live.delete(callId)
  }
}

/**
 * 视频文件发送的第三参上下文：实际下载完成后、发布前供发送路径复核最新归属。
 * `operationId` 是本次 `video_file` 分件的 IM 发送去重 id（与分件账本登记一致），
 * 不是本地意图 id；`canSend` 同步复核会话身份与运行面，产物地址的时效由宿主
 * 查询路径另行核对。
 */
export interface VideoSendContext {
  /** 发送时刻的托管会话记录。 */
  readonly session: ImSessionRecord
  /** `video_file` 分件的 IM 发送去重 id。 */
  readonly operationId: string
  /**
   * 复核当前仍可向原目标发送：存储可用、卸载未中止、原会话身份（代次、归属
   * 材料、可写主聊天）未变化。身份变化时为 false，调用方不得发布文件。
   */
  canSend(): boolean
}

/** 一次文件发送的内部结算：分件结算与收尾分段的锁定起点读数。 */
interface VideoFileSendResult {
  /** 文件分件结算。 */
  readonly outcome: PartOutcome
  /**
   * 确认回执取得时刻（确认事实结算落盘之前）锁定的收尾分段起点单调毫秒读数；
   * 观测面缺席或回执非确认时为 undefined，调用方按缺省起点计时。
   */
  readonly confirmedReceiptReadyAtMs: number | undefined
}

/** 会话的内部执行面：由工具宿主在执行期登记，持有 preset scope 的批量执行面。 */
export interface InnerExecutor {
  /**
   * 执行一个内部 MCP 工具调用。
   * @param callId - 内层调用 id。
   * @param toolName - 内部工具公共名。
   * @param args - 已含 robotId 的完整参数。
   * @param signal - 取消信号。
   * @returns 内部工具的 canonical 结果。
   */
  execute(callId: string, toolName: string, args: Record<string, unknown>, signal: AbortSignal): Promise<ToolExecutionResult>
}

/** Agent 生命周期事件披露的最小身份面：会话 id 与引用同一性。 */
export interface AgentIdentity {
  readonly session: { readonly id: string }
}

/**
 * 参数摘要：稳定序列化后取哈希，供许可核对真实参数。
 * @param args - 工具参数。
 * @returns 十六进制摘要。
 */
export function argsDigestOf(args: Record<string, unknown>): string {
  return payloadDigestOf(JSON.stringify(args))
}

/**
 * 无新消息启动恢复的接线面：tools 角色挂载后向根服务提供。根装配经原会话 id
 * 取回原 Agent 并重新核对身份后调用；实现按本 preset 的工具与配置构造内部执
 * 行器与交付面并登记执行面，登记后按剩余冻结预算续查、继续尚未发起的分件。
 */
export interface WeixinVideoResumeFace {
  /**
   * 为一个原会话接线启动恢复执行面。
   * @param sessionId - 原托管会话 id。
   * @param agent - 经原会话 id 取得的原 Agent。
   * @returns nothing。
   */
  attach(sessionId: string, agent: Agent): void
}

/** 根服务的宿主依赖。 */
export interface WeixinVideoOpsOptions {
  /** 可注入的操作持久化面。 */
  readonly persister?: OperationPersister
  /**
   * 可注入的草稿持久化面；与操作面共用同一存储域。注入后根服务装配草稿运行
   * 时端口（恢复、保存、清除），卸载排空在域关闭之前；缺席时端口不可用，进
   * 程内草稿照常工作。
   */
  readonly draftPersister?: DraftPersister
  /** 可注入的轮询时钟。 */
  readonly pollClock?: PollClock
  /** 可注入时钟。 */
  readonly now?: () => number
  /** 记录保留时长。 */
  readonly recordTtlMs: number
  /** 原请求重放载荷的保留时长；到期停止补交并清除载荷。 */
  readonly requestTtlMs?: number
  /** 单会话记录上限。 */
  readonly maxRecordsPerSession: number
  /** 专用 preset id；恢复裁决用它排除非本预设的会话。 */
  readonly agentPreset?: string
  /** 存储域已装配但打不开时置位：创建与自动交付停止，不回退内存付费。 */
  readonly disabled?: boolean
  /**
   * 卸载排空完成后的收场尾段：关闭存储域并释放写主凭据。整个卸载只执行一次，
   * 在全部在途工作收场、挂起写入排空之后调用；装配层因此不再注册并行的关域
   * effect，关域不会早于最后一次存储写。
   */
  readonly settle?: () => Promise<void>
  /** 已解析等待配置；根服务装配时缺席，tools 角色接入后注入。 */
  readonly wait?: ResolvedWait
  /** 创建通道与模型；确认时随调用配置核对。 */
  readonly generation?: GenerationTargetConfig
  /**
   * 声明运行环境具备可核实的补交证据：T 收据重放窗仍有效且素材地址寿命可证明
   * 未到期。默认（缺席或 false）缺证据不得补交；授权 PUT 的到期时刻不是素材
   * 地址寿命的证据，不参与判定。
   */
  readonly provenReplayEvidence?: boolean
  /** 可注入告警日志。 */
  readonly logger?: { warn(message: string): void }
  /** 可注入的时延观测汇聚面；缺席时发送分段不观测。 */
  readonly latencySink?: LatencySink
  /**
   * 会话重置时的收集账本收场：释放该会话的静默窗口与看门狗定时器并丢弃窗口
   * 内未判定图片与轮次。装配层注入账本的按会话清理；缺席时窗口状态不参与重
   * 置收场（最小装配无收集账本）。
   */
  readonly collectClear?: (sessionId: string) => void
}

/**
 * 提取一个错误的稳定名称用于脱敏日志：只输出错误类名，不输出消息原文——
 * 消息可能携带路径、链接或用户文本。
 * @param error - 待脱敏的错误。
 * @returns 错误类名；非 Error 值为 UnknownError。
 */
function storageErrorNameOf(error: unknown): string {
  return error instanceof Error ? error.name : 'UnknownError'
}

/** 根级服务：入站登记、操作账本、受监管轮询、分件交付与内部许可的唯一持有者。 */
export class WeixinVideoOps {
  /** 入站登记账本。 */
  readonly arrivals: ArrivalLedger
  /** 生成意图账本。 */
  readonly store: OperationStore
  /** 会话草稿账本。 */
  readonly drafts: DraftBook
  /**
   * 草稿运行时端口；接入草稿持久化面后可用，经它恢复、保存与清除持久化草稿。
   * 缺席表示未接入持久化面，进程内草稿照常工作。
   */
  readonly draftRuntime: WeixinVideoDraftRuntime | undefined
  /** 出站分件账本。 */
  readonly delivery: DeliveryLedger
  /** 内部调用许可。 */
  readonly permits = new OperationPermits()
  /** 后台交付的取消信号；卸载排空时中止，文件下载与发送随之中止。 */
  readonly backgroundSignal: AbortSignal
  /** 存储可用性；域打不开或读入失败后置为 false，创建与自动交付停止，普通会话不受影响。 */
  #ready: boolean
  /** 卸载排空进行中；在途工作的存储写不再被可用性检查拦截，仍受账本关闭拦截。 */
  #draining = false
  /** 共用的卸载排空；多次 dispose 调用等待同一次收场。 */
  #disposeSettled?: Promise<void>
  readonly #executors = new Map<string, InnerExecutor>()
  /** 会话 → 当前活跃 Agent 的精确登记；dispose 裁决用它核对原 Agent 身份。 */
  readonly #agents = new Map<string, AgentIdentity>()
  /** 无新消息启动恢复的接线面；tools 角色挂载后注册。 */
  #resumeFace: WeixinVideoResumeFace | undefined
  /** 接线面首次注册即 resolve；驱动经 {@link WeixinVideoOps.whenResumeFaceReady} 等待。 */
  readonly #resumeFaceReady = Promise.withResolvers<void>()
  /** 在途副作用工作（确认派发、补交、补发）；卸载排空等待它们收场。 */
  readonly #inFlight = new Set<Promise<unknown>>()
  /** 每个意图至多一次在途补交；每次新授权开始前检查。 */
  readonly #replayInFlight = new Set<string>()
  /** 每个意图至多一次在途的终态续跑交付；并发续跑合并到第一次。 */
  readonly #resumeInFlight = new Set<string>()
  readonly #options: WeixinVideoOpsOptions
  readonly #poller: SupervisedPoller
  readonly #background: AbortController
  readonly #observer: LatencyObserver | undefined
  #wait: ResolvedWait | undefined

  /**
   * 创建根服务并读入持久化记录；读入失败原样抛出，装配层停止创建与自动交付。
   * @param deliveryHost - 分件交付的宿主发送面。
   * @param options - 持久化与等待配置。
   */
  constructor(deliveryHost: DeliveryHost, options: WeixinVideoOpsOptions) {
    this.#options = options
    this.#ready = options.disabled !== true
    // 装配已解析的等待配置可随构造注入；tools 角色接入后 configureRuntime 以
    // 最后一次注入为准。
    this.#wait = options.wait
    const background = new AbortController()
    this.backgroundSignal = background.signal
    this.#background = background
    this.arrivals = new ArrivalLedger()
    this.store = new OperationStore({
      ...(options.persister === undefined ? {} : { persister: options.persister }),
      recordTtlMs: options.recordTtlMs,
      maxRecordsPerSession: options.maxRecordsPerSession,
      ...(options.now === undefined ? {} : { now: options.now }),
      // 域级未知状态（介质状态不可核实）立即翻转可用性：创建与自动交付停止，
      // 不等下一次写失败暴露。
      onDomainFault: error => {
        this.#ready = false
        this.#options.logger?.warn(`yootun-im-weixin-video: operation storage domain quarantined (${storageErrorNameOf(error)}); creation and auto delivery stopped`)
      },
    })
    this.drafts = new DraftBook()
    // 草稿运行时端口与操作面共用注入的持久化面；缺席时端口不可用，进程内草
    // 稿照常工作，既有无持久化装配保持现状。
    this.draftRuntime = options.draftPersister === undefined
      ? undefined
      : new WeixinVideoDraftRuntime({
        drafts: this.drafts,
        persister: options.draftPersister,
        ...(options.agentPreset === undefined ? {} : { agentPreset: options.agentPreset }),
        ...(options.logger === undefined ? {} : { logger: options.logger }),
        ...(options.now === undefined ? {} : { now: options.now }),
      })
    // 时延分段用进程单调钟（实施单 §3.11），与操作账本的墙钟分离：分段只算
    // 同进程耗时差，不受系统墙钟校准影响。
    this.#observer = options.latencySink === undefined ? undefined : new LatencyObserver(options.latencySink)
    const partSink: DeliveryPartSink | undefined = options.persister === undefined ? undefined : {
      persist: async (ownerKey, part) => {
        // 卸载排空期间在途分件的收场写回放行（仍受账本关闭拦截）；其余不可用
        // 场景（域打不开、读入失败）不落盘、不发送，按待核对处理。
        if (!this.#ready && !this.#draining) return false
        const record = this.store.of(ownerKey)
        // 非操作归属（草稿分件）不由操作账本持有；操作分件随记录受控持久化。
        if (record === undefined) return true
        const outcome = await this.store.mutate(ownerKey, ALL_OPERATION_PHASES, current => ({
          ...current,
          parts: replacePartOf(current.parts, part),
        }))
        return outcome.ok
      },
    }
    this.delivery = new DeliveryLedger(deliveryHost, options.now ?? Date.now, this.#observer, partSink)
    this.#poller = new SupervisedPoller({
      store: this.store,
      wait: () => this.#wait,
      // 查询按发起时的操作记录核对归属并取该会话的执行面：不同会话不得借用
      // 同一任务 id 的查询通道。实际读前再次核对原会话身份：退役或漂移后不
      // 发读请求，也不消耗预算。
      query: async (taskId, signal, record) => this.#queryTask(taskId, signal, record),
      verifyRead: record => this.#sessionIdentityOf(record),
      // 可判定终态时刻的单调读数：轮询器在终态落盘前取值并随回调传入，终态文
      // 字与文件收尾的分段由此覆盖终态落盘等待（验收单 §4.1）。
      observerNowMs: () => this.#observer?.now(),
      onTerminal: async (record, terminal, videoUrl, readyAtMs) => { await this.#deliverTerminal(record, terminal, videoUrl, readyAtMs) },
      onAttention: async (record, kind) => { await this.#notifyAttention(record, kind) },
      ...(options.pollClock === undefined ? {} : { clock: options.pollClock }),
      ...(options.now === undefined ? {} : { now: options.now }),
      ...(options.logger === undefined ? {} : { logger: options.logger }),
    })
  }

  /**
   * 读入持久化记录；装配层在 IM 与存储就绪后调用。读入失败时账本停用：
   * 创建与自动交付停止，普通会话不受影响。读入成功后用持久化分件重建交付
   * 去重事实，重启后已确认的分件不再重复发送。
   * @returns 载入与被隔离的行数；停用或无持久化面时为 0。
   */
  async load(): Promise<{ loaded: number; isolated: number }> {
    if (!this.#ready) return { loaded: 0, isolated: 0 }
    // 草稿读入与操作记录读入并行：读入慢（旧记录多）不阻断本次读入返回，已
    // 受理任务的按原 ID 续查不被草稿扫描拖住。读入失败只停用草稿端口并告警
    // （草稿非付费事实），不影响操作账本。
    this.draftRuntime?.load().then(summary => {
      if (summary.displaced > 0) {
        this.#options.logger?.warn(`yootun-im-weixin-video: ${summary.displaced} draft row(s) failed payload validation and were kept unwritable`)
      }
    }, (error: unknown) => {
      this.#options.logger?.warn(`yootun-im-weixin-video: draft storage load failed; draft restore and save stopped (${storageErrorNameOf(error)})`)
    })
    try {
      const summary = await this.store.load()
      for (const record of this.store.all()) {
        for (const part of record.parts) this.delivery.seedPart(record.operationId, part)
      }
      return summary
    } catch (error: unknown) {
      this.#ready = false
      throw error
    }
  }

  /** 存储是否可用；不可用时创建与自动交付停止。 */
  get ready(): boolean {
    return this.#ready
  }

  /**
   * 注入 tools 角色的已解析等待配置；重复注入以最后一次为准，幂等。
   * @param wait - tools 配置解析出的等待值。
   * @returns nothing。
   */
  configureRuntime(wait: ResolvedWait): void {
    this.#wait = wait
  }

  /**
   * 登记一个会话的内部执行面并恢复该会话的待续工作：按启动恢复的同一裁决规则
   * 逐条核对记录状态（{@link proactivelyResumableOf}）与会话身份，未受理、已
   * 归档、到限暂停与交付已完结的记录不续查、不补投，也不因同会话存在其他可续
   * 记录而动作；可续跑的记录按剩余预算续查并继续尚未发起的分件。换代、换绑、
   * 改预设或主聊天不可写的旧记录不自动动作。会话关闭即暂停，重新打开后按剩余
   * 预算续查。登记即撤销该会话全部未用许可：替换或重挂执行面后旧执行面的许可
   * 立即失效，其他会话不受影响。续跑交付登记为在途工作：卸载排空等待它收场。
   * @param sessionId - 托管会话 id。
   * @param executor - 内部执行面。
   * @returns nothing。
   */
  attachExecutor(sessionId: string, executor: InnerExecutor): void {
    this.permits.revokeSession(sessionId)
    this.#executors.set(sessionId, executor)
    const session = this.#sessionRecordLookup?.(sessionId)
    for (const record of this.store.ofSession(sessionId)) {
      // 逐条核准与启动扫描共用同一条件（startup.ts 同源）：记录已完结时不再查
      // 原任务、不再补投，发送侧的分件去重不替代这里的资格核准。
      if (!proactivelyResumableOf(record)) continue
      if (recoveryVerdictOf(record, session, this.#options.agentPreset) !== 'resumable') {
        this.#options.logger?.warn(`yootun-im-weixin-video: operation ${record.operationId} not resumed; session identity changed`)
        continue
      }
      this.#poller.schedule(record)
      void this.#track(() => this.#resumeSettledDelivery(record))
    }
  }

  /**
   * 注销一个会话的执行面；对应意图的轮询计时器停止排程、迟到的查询结果不再
   * 结算，在途查询自然收场。该会话未用的内部调用许可随注销立即撤销，其他
   * 会话不受影响。重新登记执行面后按剩余预算与到期点恢复续排。
   * @param sessionId - 托管会话 id。
   * @returns nothing。
   */
  detachExecutor(sessionId: string): void {
    this.#executors.delete(sessionId)
    this.permits.revokeSession(sessionId)
    for (const record of this.store.ofSession(sessionId)) {
      if (record.taskId !== undefined && record.wait.terminal === undefined && record.archivedAt === undefined) {
        this.#poller.cancel(record.operationId)
      }
    }
  }

  /**
   * 登记一个 Agent 生命周期事件披露的身份：会话 id → 当前活跃 Agent。同一会话
   * 的新 Agent 接替时覆盖旧登记；{@link agentDisposed} 用登记引用核对事件里的
   * Agent 是否仍是本会话的原 Agent，迟到的旧事件不误伤同 ID 新一代。
   * @param agent - `agent/created` 事件披露的 Agent。
   * @returns nothing。
   */
  trackAgent(agent: AgentIdentity): void {
    this.#agents.set(String(agent.session.id), agent)
  }

  /**
   * 一个 Agent 离开注册表的收场：仅当它仍是本会话登记的原 Agent 时按原会话
   * 摘执行面、撤全部未用许可并停止轮询（{@link detachExecutor} 同一收场）；
   * 同 ID 新一代或其他会话的登记不匹配时零动作。持久化记录保留，正常重开不
   * 受影响。
   * @param agent - `agent/disposed` 事件披露的 Agent。
   * @returns nothing。
   */
  agentDisposed(agent: AgentIdentity): void {
    const sessionId = String(agent.session.id)
    if (this.#agents.get(sessionId) !== agent) return
    this.#agents.delete(sessionId)
    this.detachExecutor(sessionId)
  }

  /**
   * 手动查询一次原任务；到限暂停的意图允许单次查询。目标缺席且有多个进行中
   * 任务时不猜对象。原会话已退役或身份（代次、归属材料、唯一可写主聊天）漂移
   * 时不读取旧任务，`identityChanged` 置位。
   * @param sessionId - 托管会话 id。
   * @param target - 可选的目标意图 id；缺席时要求唯一。
   * @returns 是否发起或合并了一次查询、查询后记录、目标不唯一与身份漂移标记。
   */
  pollManually(sessionId: string, target?: string): { queried: boolean; record: OperationRecord | undefined; ambiguous?: boolean; identityChanged?: boolean } {
    const { open, chosen } = this.#openChoiceOf(sessionId, target)
    if (target !== undefined && chosen === undefined) return { queried: false, record: undefined }
    if (chosen === undefined) return { queried: false, record: undefined, ambiguous: open.length > 1 }
    if (this.#identityVerdictOf(chosen) !== 'resumable') {
      return { queried: false, record: undefined, identityChanged: true }
    }
    // 已终态的意图没有查询资格：按当前快照回答。
    if (chosen.wait.terminal !== undefined) return { queried: false, record: chosen }
    const queried = this.#poller.pollOnce(chosen.operationId)
    return { queried, record: this.store.of(chosen.operationId) }
  }

  /**
   * 解析一次进度目标：进行中意图用于未指明时的唯一选择；目标明确时已终态的意
   * 图同样可查（按当前快照回答），否则「请说明哪一条」与只列进行中的死循环。
   */
  #openChoiceOf(sessionId: string, target?: string): { open: OperationRecord[]; chosen: OperationRecord | undefined } {
    const open = this.store.ofSession(sessionId).filter(record => record.taskId !== undefined && record.wait.terminal === undefined)
    const targetable = this.store.ofSession(sessionId).filter(record => record.taskId !== undefined && record.archivedAt === undefined)
    const chosen = target !== undefined
      ? targetable.find(record => record.operationId === target)
      : open.length === 1 ? open[0] : undefined
    return { open, chosen }
  }

  /**
   * 停止一个会话的调度：撤销该会话的许可（其他会话不受影响）、清空草稿、
   * 入站登记与收集窗口；持久化记录保留。新会话从默认模板与首图开始，旧授权
   * 不带入新会话。
   * @param sessionId - 被替换的旧托管会话 id。
   * @param generation - 被替换的旧代次；来自宿主重置事件的旧记录。
   * @returns nothing。
   */
  resetSession(sessionId: string, generation: number): void {
    this.permits.revokeSession(sessionId)
    for (const record of this.store.ofSession(sessionId)) this.#poller.cancel(record.operationId)
    // 恢复作废先于账本清空：进行中的恢复在采纳前复核作废标记，不复活已重置
    // 的稿；持久化草稿行随重置清除，防重启复活旧稿。清除异步收场并登记在途，
    // 卸载排空等待它；存储故障时行保留（清除失败由端口折算报告），不删错行。
    this.draftRuntime?.invalidate(sessionId)
    this.drafts.reset(sessionId)
    this.arrivals.drop(sessionId)
    // 重置清除按宿主事件给出的旧代次精确删行：重置事件在换代落盘后才发出，
    // 此刻旧会话记录已不可查，按当前记录定位会 identity 失败而漏删旧稿。
    const clearing = this.draftRuntime?.clearAt(sessionId, generation)
    // 清除登记为在途并在结算后移除：卸载排空等待它收场，完成的 promise 不残
    // 留在在途集合里。
    if (clearing !== undefined) void this.#track(() => clearing)
    // 收集窗口与看门狗同会话收场：窗口内未判定图片不再向退役会话投递判定，
    // 看门狗不再向新会话发放弃通知。账本内部按条目身份复核，在途投递照旧收场。
    this.#options.collectClear?.(sessionId)
  }

  /**
   * 统一的生命周期收场：先停止调度、撤销许可并中止后台交付，再等待全部在途
   * 工作（确认派发含受理存储与生成通知、补交、补发与文件分件结算）收场，然后
   * 释放分件账本与操作账本（排空挂起写入），最后执行收场尾段（关域与释放写主
   * 凭据）。多次调用共用同一次排空；收场返回后不再有新的写操作或发送。持久化
   * 记录与分件状态保留。
   */
  dispose(): Promise<void> {
    this.#disposeSettled ??= this.#drain()
    return this.#disposeSettled
  }

  /** 执行唯一一次排空；顺序与等待面见 {@link WeixinVideoOps.dispose}。 */
  async #drain(): Promise<void> {
    this.#ready = false
    this.#draining = true
    this.permits.revokeAll()
    this.#background.abort()
    await this.#poller.dispose()
    this.#executors.clear()
    this.#agents.clear()
    this.drafts.dispose()
    // 在途工作先于账本释放收场：受理存储写、通知与分件结算都要在分件账本与
    // 存储账本仍然存活时完成，收场写入才不会丢失。
    const inFlight = [...this.#inFlight]
    if (inFlight.length > 0) await Promise.allSettled(inFlight)
    await this.delivery.dispose()
    await this.store.dispose()
    // 草稿端口在域关闭前排空：在途恢复、保存与清除收场后关闭草稿持久化面。
    await this.draftRuntime?.dispose()
    await this.#options.settle?.()
  }

  /**
   * 把一次副作用工作登记为在途：卸载排空等待它收场；promise 结算后自动移除。
   * @param work - 要执行的工作。
   * @returns 工作的结算。
   */
  #track<T>(work: () => Promise<T>): Promise<T> {
    const promise = work()
    this.#inFlight.add(promise)
    return promise.finally(() => { this.#inFlight.delete(promise) })
  }

  /**
   * 消费一条真实入站消息并占用生成意图；资格不成立时不付费、不消费消息——
   * 只有全部资格核对通过且新占用落盘成功，本轮认领的确认消息才被一次性消费。
   * 全程登记为在途工作：卸载排空等待它收场，期间不再受理新确认。
   * @param input - 会话、消息键与当前草稿版本；`staging.index` 缺席时不做暂存占用。
   * @param execContext - 外层工具执行上下文（callId 与取消信号）。
   * @returns 受理、复用、拒绝或资格不成立的稳定结果。
   */
  confirm(
    input: { sessionId: string; messageKey: string; revision: number; config: ToolsConfig; staging: { dir: string; ttlMs: number; index?: StagingIndex } },
    execContext: { callId: string; signal: AbortSignal },
  ): Promise<ConfirmOutcome> {
    return this.#track(() => this.#confirm(input, execContext))
  }

  /** 确认的主体：资格核对、占用冻结与受控派发。 */
  async #confirm(
    input: { sessionId: string; messageKey: string; revision: number; config: ToolsConfig; staging: { dir: string; ttlMs: number; index?: StagingIndex } },
    execContext: { callId: string; signal: AbortSignal },
  ): Promise<ConfirmOutcome> {
    // 通道与模型在首次等待前按值冻结：本次创建只认受理时刻的调用配置，确认
    // 期间传入配置对象被调用方改动（任何落盘边界或上传回调中）不改变参数。
    const generation: GenerationTargetConfig = {
      channel: input.config.generation.channel,
      model: input.config.generation.model,
    }
    if (!this.#ready) return { ok: false, reason: 'storage', reply: STORAGE_UNAVAILABLE_TEXT }
    const arrival = this.arrivals.pending(input.sessionId, input.messageKey)
    if (arrival === undefined) return { ok: false, reason: 'no_authority', reply: '请先核对整理结果，确认后才能开始生成。' }
    const record = this.#sessionRecordOf(input.sessionId)
    if (record === undefined) return { ok: false, reason: 'identity', reply: '暂时无法识别当前微信机器人，请稍后再试。' }
    // 返回记录必须是原会话本身：宿主面沿会话链解析或返回其他会话的记录时不采信。
    if (String(record.sessionId) !== input.sessionId) {
      return { ok: false, reason: 'identity', reply: '暂时无法识别当前微信机器人，请稍后再试。' }
    }
    // 入口锁定出站身份：受理通知与兜底句按这份身份投递，创建与等待期间身份
    // 变化、卸载或关闭后不再发送任何目标。
    const identity = deliveryIdentityOf(record)
    const arrivalRevision = arrival.shownRevisionAtArrival
    if (arrivalRevision !== input.revision) {
      return { ok: false, reason: 'stale', reply: STALE_SUMMARY_TEXT }
    }
    const draft = this.drafts.of(input.sessionId)
    const workflowId = draft.versionId
    if (draft.shownRevision !== input.revision) {
      return { ok: false, reason: 'not_shown', reply: '请先等整理结果完整发送后，再回复确认。' }
    }
    if (this.arrivals.hasNewerInbound(input.sessionId, arrival)) {
      // 确认之后已有更新的入站：先让最新输入被理解，不抢跑付费。
      return { ok: false, reason: 'stale', reply: NEW_INBOUND_TEXT }
    }
    const botId = currentBotIdOf(record)
    if (botId === undefined) return { ok: false, reason: 'identity', reply: '暂时无法识别当前微信机器人，请稍后再试。' }
    const homeChat = homeChatOf(record)
    if (homeChat === undefined) return { ok: false, reason: 'identity', reply: '暂时无法识别当前微信机器人，请稍后再试。' }
    // 冻结规格分两步核对：草稿模板解析不出（配置已不含该版本）与模板下槽位缺
    // 失是不同事实——前者按模板失效引导重新核对，补图无效；后者才指引补图。
    const workflow = this.#workflowOf?.(workflowId)
    if (workflow === undefined) return { ok: false, reason: 'stale', reply: TEMPLATE_UNAVAILABLE_TEXT }
    const spec = this.#specOf(input.sessionId, workflowId)
    if (spec === undefined) return { ok: false, reason: 'draft_incomplete', reply: '整理结果不完整，请补充缺失角度后重新核对。' }
    // 占用前锁定原执行面引用：占用与上传期间执行面注销或被替换时不得借用后来
    // 换上的执行面发出创建。
    const executor = this.#executors.get(input.sessionId)
    const begin: BeginOperationInput = {
      sessionId: input.sessionId,
      generation: record.generation,
      revision: input.revision,
      // 原稿自身的草稿身份：坏行墓碑与判重按它能精确核对同稿重入。
      draftId: draft.draftId,
      confirmationMessageKey: arrival.messageKey,
      botId,
      homeChat,
      ownership: sessionOwnershipOf(record),
      spec,
    }
    const opened = await this.store.begin(begin)
    if (!opened.ok) {
      // 占用未落盘：本次未提交，不声称可能已占用次数；消息未消费，可再次确认。
      return { ok: false, reason: 'storage', reply: STORAGE_UNAVAILABLE_TEXT }
    }
    if (opened.reused) {
      // 重复确认返回原意图进度，不再上传、建单、扣额或发送第二次生成通知；
      // 原意图结果不明时按待核对口径回答，不声称已在生成。
      const reply = opened.record.phase === 'uncertain' ? SUBMISSION_UNCERTAIN_TEXT : DUPLICATE_CONFIRM_TEXT
      return { ok: true, reused: true, record: opened.record, reply }
    }
    const operation = opened.record
    // 新占用成立：本轮认领的真实确认消息在此一次性消费；并发下已被同键消费时
    // 作废刚占用的意图（尚未上传与派发，确知无副作用），不派发。
    if (this.arrivals.consume(input.sessionId, input.messageKey) === undefined) {
      await this.store.mutate(operation.operationId, ['claimed'], current => ({ ...current, phase: 'rejected', stopReason: 'arrival_already_consumed' }))
      return { ok: false, reason: 'no_authority', reply: '请先核对整理结果，确认后才能开始生成。' }
    }
    // 上传授权前对冻结所选全部图片整批预检：会话、聊天、原媒体引用、暂存标识、
    // 完整性与时效任一失效都不上传、不创建。仍匹配的失效角度移除并撤回展示
    // 资格，其余图片与展示号保留；本次意图以 rejected 收场，回复指出具体角度
    // 与第几张。重发图后草稿版本前进，重新核对确认即可。
    const expectations = this.#expectationsOf(operation)
    if (expectations === undefined) {
      await this.store.mutate(operation.operationId, ['claimed'], current => ({ ...current, phase: 'rejected', stopReason: 'staged_media_replaced' }))
      return { ok: false, reason: 'stale', reply: STALE_SUMMARY_TEXT }
    }
    // 占用落盘后紧贴复核锁定事实：执行面同一性、原会话身份（代次、机器人、
    // 唯一可写主聊天、归属材料）、已展示版本、确认之后的更新入站、存储可用性
    // 与取消信号，任一失效都不进入上传授权与直传，按确知未提交收场。
    const invalidated = this.#dispatchGateVerdictOf(operation, arrival, execContext.signal, executor)
    if (invalidated !== undefined) {
      await this.store.mutate(operation.operationId, ['claimed'], current => ({ ...current, phase: 'rejected', stopReason: invalidated.stopReason }))
      return { ok: false, reason: invalidated.outcomeReason, reply: invalidated.reply }
    }
    let inspected: InspectedStagedSelection
    try {
      inspected = await inspectStagedSelection(input.staging.dir, expectations, input.staging.ttlMs, execContext.signal)
    } catch {
      // 预检只在信号中止时抛出：本轮已取消，意图以 rejected 收场，不发送说明。
      await this.store.mutate(operation.operationId, ['claimed'], current => ({ ...current, phase: 'rejected', stopReason: 'aborted_before_upload' }))
      return { ok: false, reason: 'cancelled', reply: '' }
    }
    if (inspected.invalid.length > 0) {
      const reply = this.#applyInvalidatedMedia(operation.sessionId, operation.spec, inspected.invalid)
      await this.store.mutate(operation.operationId, ['claimed'], current => ({ ...current, phase: 'rejected', stopReason: 'staged_media_invalid' }))
      return { ok: false, reason: 'staged_invalid', reply }
    }
    // 预检整批只读一次：核对的字节直接交给上传，上传前不再重复整批读取。
    return this.#dispatch(operation, generation, input, execContext, arrival, identity, executor, inspected.valid)
  }

  /**
   * 明确要求补发原视频：对同一原任务核对产物与身份后新建一次补发分件；补发
   * 增量不产生上传、创建或扣次。补发失败与结果不明时复核归属与有效期后直接
   * 重发最新有效链接（`linkSent`），不让用户反复要求补发。已生成任务不唯一且
   * 未指明目标时不猜对象。全程登记为在途工作：卸载排空等待它收场。
   * @param sessionId - 托管会话 id。
   * @param target - 可选的目标意图 id；缺席时要求唯一。
   * @returns 补发结算；`linkSent` 为链接兜底已确认送达。
   */
  resendOriginal(sessionId: string, target?: string): Promise<{ sent: boolean; reply: string; linkSent?: boolean }> {
    return this.#track(() => this.#resendOriginal(sessionId, target))
  }

  /** 补发的主体：目标核对、原任务查询与文件分件发送。 */
  async #resendOriginal(sessionId: string, target?: string): Promise<{ sent: boolean; reply: string; linkSent?: boolean }> {
    if (!this.#ready) return { sent: false, reply: STORAGE_UNAVAILABLE_TEXT }
    const wording = {
      foreign: '这条任务不属于本会话或没有可补发的原视频，请先核对。',
      ambiguous: '有多个已生成的视频，请先说明要补发哪一条。',
      missing: '本次对话里没有可补发的已生成视频；请先确认任务已完成。',
      identity: '会话身份已变化，无法补发原视频；请人工核对后再试。',
    }
    const settled = await this.#settledVideoTargetOf(sessionId, target, wording)
    if (!settled.ok) return { sent: false, reply: settled.reply }
    const attempt = this.delivery.lastAttemptOf(settled.record.operationId, 'video_file') + 1
    const { outcome } = await this.#sendVideoFile(settled.record, settled.url, attempt)
    if (outcome.status === 'failed' || outcome.status === 'partial' || outcome.status === 'uncertain') {
      // 补发失败与结果不明都不让用户反复要求补发：复核归属与有效期后直接给有
      // 效链接（用户明确要求，已确认过的链接也按新尝试重发）；复核也没能证明
      // 有效地址时链接兜底自身已发待核对说明。
      const linked = await this.#fallbackLinkAfter(settled.record, outcome.reason, outcome.status, undefined, { repeat: true })
      return { sent: false, reply: linked ? RESEND_LINK_FALLBACK_TEXT : DELIVERY_UNCERTAIN_TEXT, ...(linked ? { linkSent: true } : {}) }
    }
    return { sent: true, reply: videoReceiptText(undefined) }
  }

  /**
   * 明确要求提供原视频链接：对同一原任务核对归属与产物有效期后，把仍有效的链
   * 接作为一条文本分件发送；不发送文件，不产生上传、创建或扣次。链接只经分件
   * 账本直发，不进入工具返回内容。全程登记为在途工作：卸载排空等待它收场。
   * @param sessionId - 托管会话 id。
   * @param target - 可选的目标意图 id；缺席时要求唯一。
   * @returns 链接发送结算。
   */
  sendOriginalLink(sessionId: string, target?: string): Promise<{ sent: boolean; reply: string }> {
    return this.#track(() => this.#sendOriginalLink(sessionId, target))
  }

  /** 主动链接的主体：目标核对、原任务查询与链接分件发送。 */
  async #sendOriginalLink(sessionId: string, target?: string): Promise<{ sent: boolean; reply: string }> {
    if (!this.#ready) return { sent: false, reply: STORAGE_UNAVAILABLE_TEXT }
    const wording = {
      foreign: '这条任务不属于本会话，无法提供它的链接；请先核对。',
      ambiguous: '有多个已生成的视频，请先说明要哪一条的链接。',
      missing: '本次对话里还没有已生成的视频；请先确认任务已完成。',
      identity: '会话身份已变化，无法提供原视频链接；请人工核对后再试。',
    }
    const settled = await this.#settledVideoTargetOf(sessionId, target, wording)
    if (!settled.ok) return { sent: false, reply: settled.reply }
    const attempt = this.delivery.lastAttemptOf(settled.record.operationId, 'video_link') + 1
    const outcome = await this.delivery.publishTextPart(
      { ownerKey: settled.record.operationId, sessionId: settled.record.sessionId },
      'video_link',
      originalVideoLinkText(settled.url),
      attempt,
    )
    return deliveredOf(outcome) ? { sent: true, reply: LINK_SENT_TEXT } : { sent: false, reply: LINK_NOT_SENT_TEXT }
  }

  /**
   * 补发与主动链接共用的目标核对：解析唯一已成功且未归档的目标、复核会话身份、
   * 只读查询原任务并按当前时刻重选仍有效的产物地址。跨会话目标、多目标未指明
   * 与身份漂移按调用方提供的文案拒绝，产物失效按产物不可用拒绝。
   * @param sessionId - 托管会话 id。
   * @param target - 可选的目标意图 id；缺席时要求唯一。
   * @param text - 各拒绝分支的用户文案。
   * @returns 核对通过的目标记录与有效地址，或拒绝文案。
   */
  async #settledVideoTargetOf(
    sessionId: string,
    target: string | undefined,
    text: { readonly foreign: string; readonly ambiguous: string; readonly missing: string; readonly identity: string },
  ): Promise<{ ok: true; record: OperationRecord; url: string } | { ok: false; reply: string }> {
    const completed = this.store.ofSession(sessionId)
      .filter(record => record.phase === 'accepted' && record.wait.terminal?.status === 'succeeded' && record.archivedAt === undefined)
    const record = target !== undefined
      ? completed.find(item => item.operationId === target)
      : completed.length === 1 ? completed[0] : undefined
    if (target !== undefined && record === undefined) return { ok: false, reply: text.foreign }
    if (record === undefined && completed.length > 1) return { ok: false, reply: text.ambiguous }
    if (record === undefined) return { ok: false, reply: text.missing }
    if (this.#identityVerdictOf(record) !== 'resumable') return { ok: false, reply: text.identity }
    const view = await this.#queryTaskView(record)
    if (view === undefined || view.status !== 'succeeded') return { ok: false, reply: VIDEO_UNAVAILABLE_TEXT }
    // 查询期间资格可能已失效：紧贴后续发送再复核一次，不向已换代或已停止的目标投递。
    if (!this.#sessionIdentityOf(record)) return { ok: false, reply: text.identity }
    const url = videoOutputOf(view.outputs, this.#now())
    if (url === undefined) return { ok: false, reply: VIDEO_UNAVAILABLE_TEXT }
    return { ok: true, record, url }
  }

  /**
   * 原键原参受控补交：对结果不明且仍持有原请求载荷的意图，用同一幂等键与逐字
   * 相同的原请求重新调用创建；T 的同键重放返回受理快照，不产生第二次任务。
   * 每次授权至多一次在途补交；取消信号已中止、环境缺可核实补交证据或资格
   * 不成立时不写入。重放落盘后、实际调用前按最新读数重新核对全部授权要件
   * （取消、执行面同一性、会话身份、原记录、重放窗与更晚入站），任一失效都不
   * 写第二次，保留原未决。全程登记为在途工作：卸载排空等待它收场。
   * @param sessionId - 托管会话 id。
   * @param options - 可选目标意图 id、取消信号与本轮已认领的确认入站登记；
   * 缺席目标时要求唯一。
   * @returns 补交结算。
   */
  retryOriginalSubmission(sessionId: string, options: { target?: string; signal?: AbortSignal; arrival?: ArrivalRecord } = {}): Promise<RetryOriginalOutcome> {
    return this.#track(() => this.#retryOriginalSubmission(sessionId, options))
  }

  /** 补交的主体：授权复核与受控重放。 */
  async #retryOriginalSubmission(sessionId: string, options: { target?: string; signal?: AbortSignal; arrival?: ArrivalRecord } = {}): Promise<RetryOriginalOutcome> {
    if (!this.#ready) return { ok: false, reason: 'storage', reply: STORAGE_UNAVAILABLE_TEXT }
    const candidates = this.store.ofSession(sessionId).filter(record =>
      record.phase === 'uncertain'
      && record.archivedAt === undefined
      && record.replay !== undefined
      && record.replay.until > this.#now())
    let record = options.target !== undefined
      ? candidates.find(item => item.operationId === options.target)
      : candidates.length === 1 ? candidates[0] : undefined
    if (options.target !== undefined && record === undefined) {
      return { ok: false, reason: 'not_replayable', reply: '这条原提交不能安全重试；请先人工核对任务状态。' }
    }
    if (record === undefined && candidates.length > 1) {
      return { ok: false, reason: 'ambiguous', reply: '有多个未核对的原提交，请先说明要重试哪一次。' }
    }
    if (record === undefined) {
      return { ok: false, reason: 'no_target', reply: '本次对话里没有可重试的原提交；请先核对任务状态，不要重复确认。' }
    }
    if (this.#identityVerdictOf(record) !== 'resumable') {
      return { ok: false, reason: 'identity', reply: '会话身份已变化，不能重试原提交；请人工核对。' }
    }
    // 取消优先于补交：信号已中止时不再发出写请求，也不改账本。
    if (options.signal?.aborted === true) {
      return { ok: false, reason: 'not_replayable', reply: '本次重试已取消，原提交保持待核对；请先人工核对任务状态。' }
    }
    // 环境缺可核实补交证据（T 收据重放窗与素材地址寿命）时默认不得补交：
    // 只提示人工核对，不发出可能首次生效的写请求。
    if (this.#options.provenReplayEvidence !== true) {
      return { ok: false, reason: 'not_replayable', reply: '这次提交还没有可核实的重试依据；请先人工核对任务状态，不要重复确认。' }
    }
    const executor = this.#executors.get(sessionId)
    if (executor === undefined) return { ok: false, reason: 'storage', reply: STORAGE_UNAVAILABLE_TEXT }
    if (this.#replayInFlight.has(record.operationId)) {
      return { ok: false, reason: 'busy', reply: '上一次补交仍在进行，请稍后回复「查进度」核对结果。' }
    }
    const resumed = await this.store.beginReplay(record.operationId)
    if (!resumed.ok) return { ok: false, reason: 'not_replayable', reply: '原提交不能安全重试；请先人工核对任务状态。' }
    // 重放已落盘：紧贴执行面前按最新读数重新核对补交资格。取消、原执行面同一
    // 性、会话身份（代次、归属摘要、可写主聊天）、原记录与重放窗、更晚入站任一
    // 不成立都不写第二次：回滚保留原未决与重放载荷，绝不改成 rejected。
    const replay = resumed.record.replay
    if (!this.#replayGatePassedOf(resumed.record, sessionId, executor, options)) {
      await this.store.mutate(record.operationId, ['dispatching'], current => ({ ...current, phase: 'uncertain' }))
      return { ok: false, reason: 'not_replayable', reply: REPLAY_GATE_BLOCKED_TEXT }
    }
    this.#replayInFlight.add(record.operationId)
    // 资格复核通过后锁定出站身份：补交受理的通知与兜底句按这份身份投递，执行
    // 返回前后身份变化、关闭或卸载排空都不再发送，受理事实照常保存。
    const sessionRecord = this.#sessionRecordOf(sessionId)
    if (sessionRecord === undefined || String(sessionRecord.sessionId) !== sessionId) {
      await this.store.mutate(record.operationId, ['dispatching'], current => ({ ...current, phase: 'uncertain' }))
      return { ok: false, reason: 'identity', reply: REPLAY_GATE_BLOCKED_TEXT }
    }
    const identity = deliveryIdentityOf(sessionRecord)
    try {
      const args: Record<string, unknown> = {
        request: replay?.request,
        confirm: true,
        robotId: record.botId,
        idempotencyKey: record.idempotencyKey,
      }
      const callId = `retry:${randomUUID()}`
      let result: ToolExecutionResult
      try {
        result = await this.#executeWithPermit(executor, callId, INNER_CREATE_TOOL, args, sessionId, options.signal ?? new AbortController().signal)
      } catch {
        // 补交请求可能已发：按未知结果处理，保留原载荷供再次明确授权。
        await this.store.mutate(record.operationId, ['dispatching'], current => ({ ...current, phase: 'uncertain' }))
        return { ok: false, reason: 'uncertain', reply: SUBMISSION_UNCERTAIN_TEXT }
      }
      const settled = await this.#settleCreation(resumed.record, result, identity, replay?.request.channel ?? '')
      if (settled.ok) return { ok: true, record: settled.record, reply: settled.reply }
      const reason = settled.reason === 'rejected' || settled.reason === 'idempotency' || settled.reason === 'storage' || settled.reason === 'uncertain'
        ? settled.reason
        : 'uncertain'
      return { ok: false, reason, reply: settled.reply }
    } finally {
      this.#replayInFlight.delete(record.operationId)
    }
  }

  /**
   * 补交资格的落盘后复核：重放载荷进入 `dispatching` 之后、实际调用执行面之前，
   * 按最新读数重查全部授权要件。存储可用性、中止信号、执行面更换或注销、会话
   * 身份（代次、归属摘要、可写主聊天）变化、原记录失去重放载荷或已过重放窗、
   * 确认入站之后又有更新入站，任一成立都不得发出第二次创建。
   * @param record - `beginReplay` 落盘后的最新记录。
   * @param sessionId - 托管会话 id。
   * @param executor - 复核前取到的原执行面引用。
   * @param options - 本次补交的取消信号与本轮已认领的确认入站。
   * @returns 资格仍成立时为 true。
   */
  #replayGatePassedOf(
    record: OperationRecord,
    sessionId: string,
    executor: InnerExecutor,
    options: { signal?: AbortSignal; arrival?: ArrivalRecord },
  ): boolean {
    // 存储可用性紧贴实际调用复核：重放落盘后域进入未知状态时不写第二次。
    if (!this.#ready) return false
    if (options.signal?.aborted === true) return false
    if (this.#executors.get(sessionId) !== executor) return false
    if (this.#identityVerdictOf(record) !== 'resumable') return false
    const replay = record.replay
    if (replay === undefined || replay.until <= this.#now()) return false
    if (options.arrival !== undefined && this.arrivals.hasNewerInbound(sessionId, options.arrival)) return false
    return true
  }

  /**
   * 回答一次进度：一次主动查询只发一次读请求，与在途查询合并。进行中任务不
   * 唯一且未指明目标时不猜对象。
   * @param sessionId - 托管会话 id。
   * @param now - 当前时刻。
   * @param target - 可选的目标意图 id。
   * @returns 用户可见进度句。
   */
  progressOf(sessionId: string, now: number, target?: string): string {
    if (target !== undefined && !this.store.ofSession(sessionId).some(record => record.operationId === target)) {
      return PROGRESS_TARGET_MISSING_TEXT
    }
    const manual = this.pollManually(sessionId, target)
    if (manual.record === undefined) {
      if (manual.identityChanged === true) return PROGRESS_IDENTITY_CHANGED_TEXT
      if (manual.ambiguous === true) return PROGRESS_AMBIGUOUS_TEXT
      // idle 分支投影的是原会话的未决与终态事实：身份漂移后按身份变化说明。
      if (this.#sessionRetiredOf(sessionId)) return PROGRESS_IDENTITY_CHANGED_TEXT
      return this.#progressIdleTextOf(sessionId)
    }
    return this.#progressRecordTextOf(manual.record, now)
  }

  /**
   * 回答一次进度并等待本次实际查询结算后按最新事实投影：与 {@link progressOf}
   * 同一目标解析与投影口径，但在投影前经轮询器发起恰好一次读请求并等待其落账，
   * 不产生第二次查询。已终态或已归档的意图没有查询资格，直接按当前快照回答；
   * 原会话退役或身份漂移时不发起查询，查询挂起期间身份变化也不投影任务事实，
   * 都按身份变化如实说明。
   * @param sessionId - 托管会话 id。
   * @param now - 当前时刻。
   * @param target - 可选的目标意图 id。
   * @returns 用户可见进度句。
   */
  async progressAfterPoll(sessionId: string, now: number, target?: string): Promise<string> {
    if (target !== undefined && !this.store.ofSession(sessionId).some(record => record.operationId === target)) {
      return PROGRESS_TARGET_MISSING_TEXT
    }
    const { open, chosen } = this.#openChoiceOf(sessionId, target)
    if (chosen === undefined) {
      // idle 分支投影的是原会话的未决与终态事实：身份漂移后按身份变化说明。
      if (this.#sessionRetiredOf(sessionId)) return PROGRESS_IDENTITY_CHANGED_TEXT
      return open.length > 1 ? PROGRESS_AMBIGUOUS_TEXT : this.#progressIdleTextOf(sessionId)
    }
    // 手查只认原会话身份：退役或身份漂移后不读取旧任务，也不按旧快照报进度。
    if (this.#identityVerdictOf(chosen) !== 'resumable') return PROGRESS_IDENTITY_CHANGED_TEXT
    // 已终态的意图没有查询资格：直接按当前快照投影，分件事实区分交付现状。
    if (chosen.wait.terminal !== undefined) return this.#progressRecordTextOf(chosen, now)
    // 一次实际查询并等待结算；查询失败也落账为最近错误，由同一投影如实说明。
    const polled = await this.#poller.pollNow(chosen.operationId)
    // 查询挂起期间身份可能已变化：变化后的身份不投影原任务事实。
    if (this.#identityVerdictOf(chosen) !== 'resumable') return PROGRESS_IDENTITY_CHANGED_TEXT
    if (polled === undefined) return this.#progressIdleTextOf(sessionId)
    return this.#progressRecordTextOf(polled, now)
  }

  /** 没有进行中意图时的进度投影：只投影当前身份的记录，未决提交优先，单条终态按交付事实，多条终态不猜新旧。 */
  #progressIdleTextOf(sessionId: string): string {
    // 逐条按当前身份过滤：其他身份的未决与终态都是原会话的事实，变化后的身份
    // 不接收，也不因它们改变当前身份的投影。
    const records = this.store.ofSession(sessionId).filter(record => this.#identityVerdictOf(record) === 'resumable')
    // 未决提交优先于任何旧终态：待核对的付费事实比上一条的结果更要紧。
    const submissionUncertain = records.find(item =>
      item.phase === 'uncertain' && item.archivedAt === undefined && item.wait.terminal === undefined)
    if (submissionUncertain !== undefined) return SUBMISSION_UNCERTAIN_TEXT
    const terminalRecords = records.filter(item => item.wait.terminal !== undefined)
    if (terminalRecords.length === 1) {
      const terminalRecord = terminalRecords[0]
      const terminal = terminalRecord?.wait.terminal
      if (terminalRecord === undefined || terminal === undefined) return PROGRESS_SESSION_EMPTY_TEXT
      if (terminal.status !== 'succeeded') return taskTerminalText(terminal.status, terminal.reason)
      return this.#succeededProgressTextOf(terminalRecord, this.#now())
    }
    // 多条终态不按会话序猜最新：指明对象由用户决定，明确目标时走目标查询路径。
    if (terminalRecords.length > 1) return PROGRESS_TERMINAL_AMBIGUOUS_TEXT
    return PROGRESS_SESSION_EMPTY_TEXT
  }

  /** 按一条操作记录投影进度：终态优先，其次查询错误，否则报告仍在生成。 */
  #progressRecordTextOf(record: OperationRecord, now: number): string {
    const known = this.store.of(record.operationId)?.wait.terminal
    if (known !== undefined) {
      if (known.status !== 'succeeded') return taskTerminalText(known.status, known.reason)
      return this.#succeededProgressTextOf(record, now)
    }
    // 上一次核对失败不伪装成正在生成：如实说明核对没成功，稍后会自动再试。
    if (record.wait.lastQueryError !== undefined) return QUERY_ERROR_TEXT
    return progressText('running', elapsedMinutesOf(record.wait, now))
  }

  /**
   * 任务已成功时的进度句：按交付事实区分已发文件、仅发过链接、尚无确认交付与
   * 仍无任何确认的兜底说明，不把「已生成」冒充「已送达」，也不在交付没有着落
   * 时声称正在发送。主动进度、查询后投影与终态后的空闲投影共用。
   * @param record - 已落终态的操作记录。
   * @param now - 当前时刻。
   * @returns 用户可见进度句。
   */
  #succeededProgressTextOf(record: OperationRecord, now: number): string {
    const timing = elapsedMinutesOf(record.wait, now)
    const fact = deliveryFactOf(this, record.operationId)
    if (fact === 'file') return videoReceiptText(timing)
    if (fact === 'link') return LINK_DELIVERED_PROGRESS_TEXT
    // 尚无确认交付：终态说明已确认送达说明兜底没能给出交付（如产物已过期），
    // 不再冒充「正在发送」，引导用户主动补发或要链接。
    const receipt = this.delivery.partOf(record.operationId, 'video_receipt', 1)
    return receipt?.state === 'confirmed' ? UNDELIVERED_PROGRESS_TEXT : DELIVERING_TEXT
  }

  /**
   * 派发一个已占用的意图：按冻结规格上传、构造请求、受控创建并结算受理。
   * 上传自授权到结束占用全部暂存引用（`finally` 对称释放）；`uploading` 写回
   * 后、`prepared` 与 `dispatching` 落盘后各按最新读数复核一次派发资格，任何
   * 变化都不发授权、直传或创建。
   * @param operation - 已占用的意图记录。
   * @param generation - 受理时刻冻结的通道与模型；派发只用这份值。
   * @param input - 会话与暂存目录。
   * @param execContext - 外层工具执行上下文。
   * @param arrival - 本轮认领的确认入站登记。
   * @param identity - 受理入口锁定的出站身份。
   * @param executor - 占用前锁定的原执行面引用；注销或被替换后不借用。
   * @param verified - 占用后整批预检通过的全部项；字节与核对时刻一致。
   */
  async #dispatch(
    operation: OperationRecord,
    generation: GenerationTargetConfig,
    input: { sessionId: string; staging: { dir: string; ttlMs: number; index?: StagingIndex } },
    execContext: { callId: string; signal: AbortSignal },
    arrival: ArrivalRecord,
    identity: DeliveryIdentity,
    executor: InnerExecutor | undefined,
    verified: readonly VerifiedStagedMedia[],
  ): Promise<ConfirmOutcome> {
    const moved = await this.store.mutate(operation.operationId, ['claimed'], current => ({ ...current, phase: 'uploading' }))
    if (!moved.ok) return { ok: false, reason: 'storage', reply: STORAGE_UNAVAILABLE_TEXT }
    // `uploading` 已写回、预检已完成：首次上传授权前按最新读数复核全部派发
    // 资格，任一失效都不发授权与 PUT，按确知未提交收场。
    const beforeUpload = this.#dispatchGateVerdictOf(operation, arrival, execContext.signal, executor)
    if (beforeUpload !== undefined) {
      await this.store.mutate(operation.operationId, ['uploading'], current => ({ ...current, phase: 'rejected', stopReason: beforeUpload.stopReason }))
      return { ok: false, reason: beforeUpload.outcomeReason, reply: beforeUpload.reply }
    }
    // 上传按冻结槽位顺序执行；上传完成顺序不参与排序。
    const stagedIds = operation.spec.orderedMedia.map(media => media.stagedId)
    const stagingIndex = input.staging.index
    if (stagingIndex !== undefined) {
      for (const stagedId of stagedIds) stagingIndex.occupy(stagedId)
    }
    let uploaded: { url: string }[]
    try {
      const batch = await uploadVerifiedStaged(verified, this.#workbenchOf(input.sessionId), execContext.signal, this.#uploadOptionsOf(input.sessionId))
      uploaded = batch.items
    } catch (error: unknown) {
      // 执行信号已中止：创建请求未发出，诚实收场为取消——轮次已中止，不发送
      // 「上传失败可重试」的说明，也不建议重试。
      if (execContext.signal.aborted) {
        await this.store.mutate(operation.operationId, ['uploading'], current => ({ ...current, phase: 'rejected', stopReason: 'aborted_during_upload' }))
        return { ok: false, reason: 'cancelled', reply: '' }
      }
      const code = error instanceof MediaWorkflowError ? error.code : 'upload_failed'
      const reply = code === 'staged_not_found' || code === 'staged_expired'
        ? MEDIA_RESEND_REQUIRED_TEXT
        : code === 'uploader_not_configured'
          ? UPLOADER_NOT_CONFIGURED_TEXT
          : UPLOAD_RETRY_TEXT
      await this.store.mutate(operation.operationId, ['uploading'], current => ({ ...current, phase: 'rejected' }))
      return { ok: false, reason: 'upload', reply }
    } finally {
      // 占用与释放对称：上传结算（含失败与取消）后暂存引用重新可被回收。
      if (stagingIndex !== undefined) {
        for (const stagedId of stagedIds) stagingIndex.vacate(stagedId)
      }
    }
    const prepared = await this.store.mutate(operation.operationId, ['uploading'], current => ({ ...current, phase: 'prepared' }))
    if (!prepared.ok) return { ok: false, reason: 'storage', reply: STORAGE_UNAVAILABLE_TEXT }
    // prepared → 复核执行面同一性/取消/原代次/原可写主聊天/已展示版/新入站 → 任何变化不派发。
    const invalidated = this.#dispatchGateVerdictOf(operation, arrival, execContext.signal, executor)
    if (invalidated !== undefined) {
      // 尚未发出创建请求，确知无副作用：释放资格，用户重新核对后可再次确认。
      await this.store.mutate(operation.operationId, ['prepared'], current => ({ ...current, phase: 'rejected', stopReason: invalidated.stopReason }))
      return { ok: false, reason: invalidated.outcomeReason, reply: invalidated.reply }
    }
    const request = this.#requestOf(operation, uploaded, generation)
    // 复核通过 → 原子写 dispatching 与短期重放载荷 → 受控调用。
    const beforeDispatch = await this.store.mutate(operation.operationId, ['prepared'], current => ({
      ...current,
      phase: 'dispatching',
      replay: { request, until: this.#now() + this.#requestTtlMs },
    }))
    if (!beforeDispatch.ok) return { ok: false, reason: 'storage', reply: STORAGE_UNAVAILABLE_TEXT }
    // dispatching 已落盘但尚未调用：实际内层调用前无 await 再复核一次——执行面
    // 同一性、返回记录的原会话 id、归属材料、机器人、后到入站、版本推进、身份
    // 变化与取消都止步于此。确知未发出创建请求，按未提交收场。
    const lastGate = this.#dispatchGateVerdictOf(operation, arrival, execContext.signal, executor)
    if (lastGate !== undefined) {
      await this.store.mutate(operation.operationId, ['dispatching'], current => ({ ...current, phase: 'rejected', stopReason: lastGate.stopReason }))
      return { ok: false, reason: lastGate.outcomeReason, reply: lastGate.reply }
    }
    if (executor === undefined) {
      // 闸门已拦执行面缺席；此处保底并收窄类型：同样按未提交收场，不判已发不明。
      await this.store.mutate(operation.operationId, ['dispatching'], current => ({ ...current, phase: 'rejected', stopReason: 'executor_unavailable' }))
      return { ok: false, reason: 'no_authority', reply: EXECUTOR_UNAVAILABLE_TEXT }
    }
    const args: Record<string, unknown> = {
      request,
      confirm: true,
      robotId: operation.botId,
      idempotencyKey: operation.idempotencyKey,
    }
    const callId = `${execContext.callId}:video-create`
    let result: ToolExecutionResult
    try {
      result = await this.#executeWithPermit(executor, callId, INNER_CREATE_TOOL, args, operation.sessionId, execContext.signal)
    } catch {
      // 请求可能已发：按未知结果处理，停止自动写入。
      await this.store.mutate(operation.operationId, ['dispatching'], current => ({ ...current, phase: 'uncertain' }))
      return { ok: false, reason: 'uncertain', reply: SUBMISSION_UNCERTAIN_TEXT }
    }
    return this.#settleCreation(operation, result, identity, request.channel)
  }

  /**
   * 派发闸门复核：占用与 `uploading` 写回后、`prepared` 与 `dispatching` 落盘后
   * 各按最新读数重查一次本次派发资格。存储可用性、中止信号、原执行面同一性
   * （注销或被替换后不借用）、返回记录仍是原会话本身、原会话代次、原机器人、
   * 原可写主聊天、归属材料（所有者、工作区、稳定键、预设）、冻结所选仍是当前
   * 草稿同版占据的原槽位（同版换稿或替换槽位后原稿资格不得沿用）、已展示版本、
   * 确认消息之后的入站，任一变化本次资格即失效；执行面或身份失效时创建请求
   * 尚未发出，按未提交收场而非结果不明。资格成立时返回 undefined。
   * @param operation - 已占用的意图记录。
   * @param arrival - 本轮认领的确认入站登记。
   * @param signal - 外层工具执行取消信号。
   * @param executor - 占用前锁定的原执行面引用。
   * @returns 资格失效的落盘原因、结果原因与用户文案；可派发时为 undefined。
   */
  #dispatchGateVerdictOf(
    operation: OperationRecord,
    arrival: ArrivalRecord,
    signal: AbortSignal,
    executor: InnerExecutor | undefined,
  ): { readonly stopReason: string; readonly outcomeReason: 'no_authority' | 'identity' | 'stale' | 'storage'; readonly reply: string } | undefined {
    // 存储可用性紧贴实际调用复核：dispatching 落盘后介质进入域级未知状态时
    // 不再发出创建，不把内存可用态当作介质可用。
    if (!this.#ready) {
      return { stopReason: 'storage_unavailable', outcomeReason: 'storage', reply: STORAGE_UNAVAILABLE_TEXT }
    }
    if (signal.aborted) {
      return { stopReason: 'aborted_before_dispatch', outcomeReason: 'no_authority', reply: DISPATCH_CANCELLED_TEXT }
    }
    // 原执行面同一性：执行面被注销或换成其他执行面后不得借用，创建请求尚未
    // 发出，按未提交收场。
    if (executor === undefined || this.#executors.get(operation.sessionId) !== executor) {
      return { stopReason: 'executor_unavailable', outcomeReason: 'no_authority', reply: EXECUTOR_UNAVAILABLE_TEXT }
    }
    const session = this.#sessionRecordOf(operation.sessionId)
    // 返回记录必须仍是原会话本身：宿主面沿会话链解析或返回其他会话记录时不采信。
    if (session === undefined || String(session.sessionId) !== operation.sessionId || session.generation !== operation.generation) {
      return { stopReason: 'generation_changed', outcomeReason: 'identity', reply: IDENTITY_CHANGED_TEXT }
    }
    if (currentBotIdOf(session) !== operation.botId) {
      return { stopReason: 'bot_changed', outcomeReason: 'identity', reply: IDENTITY_CHANGED_TEXT }
    }
    const homeChat = homeChatOf(session)
    if (homeChat === undefined || homeChat !== operation.homeChat) {
      return { stopReason: 'home_chat_changed', outcomeReason: 'identity', reply: IDENTITY_CHANGED_TEXT }
    }
    // 归属材料（所有者、工作区、稳定键、预设）任一变化都视为身份漂移。
    if (operation.ownership !== undefined && !ownershipMatchesOf(operation.ownership, session)) {
      return { stopReason: 'ownership_changed', outcomeReason: 'identity', reply: IDENTITY_CHANGED_TEXT }
    }
    // 冻结所选必须仍是原稿原版的原槽位：同版换稿或替换槽位后，本次意图不得
    // 沿用，替换后的新稿也不受旧失效结果影响。
    if (this.#expectationsOf(operation) === undefined) {
      return { stopReason: 'staged_media_replaced', outcomeReason: 'stale', reply: STALE_SUMMARY_TEXT }
    }
    if (this.drafts.of(operation.sessionId).shownRevision !== operation.revision) {
      return { stopReason: 'revision_advanced', outcomeReason: 'stale', reply: STALE_SUMMARY_TEXT }
    }
    if (this.arrivals.hasNewerInbound(operation.sessionId, arrival)) {
      return { stopReason: 'new_inbound', outcomeReason: 'stale', reply: NEW_INBOUND_TEXT }
    }
    return undefined
  }

  /**
   * 签发一次性许可并经原执行面执行一次内部调用：许可绑定会话、工具与参数摘要，
   * 执行结束（含异常）立即失效，取消信号中止也立即撤销；`finally` 撤销许可并
   * 移除取消监听，不残留。
   * @param executor - 原执行面引用。
   * @param callId - 内层调用 id。
   * @param toolName - 内部工具公共名。
   * @param args - 已含 robotId 的完整参数。
   * @param sessionId - 原会话 id。
   * @param signal - 取消信号。
   * @returns 内部工具的 canonical 结果。
   */
  async #executeWithPermit(
    executor: InnerExecutor,
    callId: string,
    toolName: string,
    args: Record<string, unknown>,
    sessionId: string,
    signal: AbortSignal,
  ): Promise<ToolExecutionResult> {
    this.permits.issue(callId, toolName, sessionId, argsDigestOf(args))
    const onAbort = (): void => { this.permits.revoke(callId) }
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      return await executor.execute(callId, toolName, args, signal)
    } finally {
      // 一次性许可随本次执行面调用结束失效；guard 已消费时删除是幂等的。
      this.permits.revoke(callId)
      signal.removeEventListener('abort', onAbort)
    }
  }

  /**
   * 冻结所选与当前草稿的对账：草稿未换稿且每个冻结槽位仍被同一暂存标识占据
   * 时，返回携带原媒体引用的上传期望；任一槽位已被替换或换稿时返回 undefined
   * ——替换后的图是当前草稿的事实，旧失效结果不得删除或上传它。
   * @param operation - 已占用的意图记录。
   * @returns 上传期望列表，或冻结所选已被替换时为 undefined。
   */
  #expectationsOf(operation: OperationRecord): StagedUploadExpectation[] | undefined {
    const draft = this.drafts.of(operation.sessionId)
    if (operation.draftId !== undefined && draft.draftId !== operation.draftId) return undefined
    const expectations: StagedUploadExpectation[] = []
    for (const media of operation.spec.orderedMedia) {
      const slot = draft.slots.get(media.angle)
      if (slot === undefined || slot.stagedId !== media.stagedId) return undefined
      expectations.push({ stagedId: media.stagedId, chat: operation.homeChat, mediaId: slot.mediaId, sessionId: operation.sessionId })
    }
    return expectations
  }

  /**
   * 应用一次素材失效结果：只移除当前草稿仍占据该角度且暂存标识与冻结所选
   * 一致的失效槽位，其余图片、槽位与展示号保持原分配；发生移除时撤回展示
   * 资格（核对单不再完整可信，重发后需重新核对）。预检期间已被换图的角度
   * 不受旧结果影响。回复逐一指出失效角度的图号、角度与用户展示号。
   * @param sessionId - 托管会话 id。
   * @param spec - 本次确认冻结的规格。
   * @param invalid - 预检收集的失效项。
   * @returns 用户可见的失效说明与重发指引。
   */
  #applyInvalidatedMedia(sessionId: string, spec: FrozenSpec, invalid: readonly InvalidStagedMedia[]): string {
    const draft = this.drafts.of(sessionId)
    const workflow = this.#workflowOf?.(draft.versionId)
    const named: string[] = []
    for (const item of invalid) {
      const media = spec.orderedMedia.find(candidate => candidate.stagedId === item.stagedId)
      if (media === undefined) continue
      const slot = draft.slots.get(media.angle)
      if (slot === undefined || slot.stagedId !== media.stagedId) continue
      draft.slots.delete(media.angle)
      const step = workflow?.steps.find(candidate => candidate.key === media.angle)
      const label = step?.label ?? media.angle
      const hint = step?.hint ?? '对应角度'
      named.push(`${label}（${hint}，您发的第 ${slot.ordinal} 张）`)
    }
    // 只要有失效被应用就推进一次版本并撤回展示资格：核对单引用的素材已不可信，
    // 整次移除只 bump 一次，重发后需按新版本重新核对确认。
    if (named.length > 0) this.drafts.bump(sessionId)
    if (named.length === 0) return STALE_SUMMARY_TEXT
    const kept = draft.slots.size
    const keptLine = kept > 0 ? `其余 ${kept} 张已保留。` : '本次整理的照片都已失效。'
    return `${named.join('、')}的照片已失效或不是本次核对的图片，请重新发送后再确认；${keptLine}`
  }

  /**
   * 结算一次创建结果：有效受理、业务拒绝、幂等冲突或结果不明。拒绝判定只信
   * canonical 分类器读出的 T 可证明无副作用的结构化码——官方 MCP 客户端把
   * `isError` 结果包装成 `McpToolError`（code `MCP_TOOL_ERROR`、message 为 T
   * `tool_error` 的信封 JSON 文本），分类器同时采信非包装业务码与该包装下
   * 完整严格的信封；错误文本里出现的业务码与未知夹带一律不参与分类。生成中
   * 通知与兜底句按受理入口锁定的出站身份投递：创建返回前后身份变化、关闭或
   * 卸载排空都不再发送任何目标，受理 id 与等待状态照常保存，不吞已可信的
   * 受理事实。生成通知的观测分段以生成回执确认可用的时刻为计时起点，受理
   * 落盘、发送前落盘与 `im.send` 全程计入；同键重放与兜底句沿用同一锁定值。
   * 受理落盘同时冻结受理时刻的轮询预算值拷贝，配置热更与重启重建
   * 不改变该意图的查询节奏；等待配置未注入时不写冻结预算。
   * @param operation - 派发时的意图记录。
   * @param result - 内部创建工具的 canonical 结果。
   * @param identity - 受理入口锁定的出站身份。
   * @param expectedChannel - 本次实际发出的创建请求通道，供受理回执一致性校验。
   */
  async #settleCreation(operation: OperationRecord, result: ToolExecutionResult, identity: DeliveryIdentity, expectedChannel: string): Promise<ConfirmOutcome> {
    if (result.isError) {
      const code = canonicalCreationErrorCodeOf(result.error.info, result.error.message)
      if (isIdempotencyOutcomeCode(code)) {
        // T 已应答：键已到达服务端。冲突、处理中与结果未知都不再补交——清除原
        // 请求载荷，停止自动重发、禁止换键，按三种结果分别给核对指引。
        await this.store.mutate(operation.operationId, ['dispatching'], current => ({
          ...current,
          phase: 'uncertain',
          replay: undefined,
          replayDigest: undefined,
        }))
        return { ok: false, reason: 'idempotency', reply: idempotencyReplyOf(code) }
      }
      if (isZeroSideEffectRejection(code)) {
        // 明确零副作用拒绝（仅 T 受理事务前拒绝九码）：不轮询、不发送生成中通知；
        // 受理资格随重放载荷一起释放。拒绝说明的分段起点锁定在拿到可判定结果、
        // rejected 写回之前的时刻：其后的拒绝落盘等待计入分段（验收单 §4.1 受
        // 理/拒绝口径）。读数经内部 ConfirmOutcome 透传给工具层，不进模型可见
        // 结果。
        const readyAtMs = this.#observer?.now()
        await this.store.mutate(operation.operationId, ['dispatching'], current => ({ ...current, phase: 'rejected', replay: undefined }))
        return { ok: false, reason: 'rejected', ...(readyAtMs === undefined ? {} : { readyAtMs }), reply: createFailureReply(code) }
      }
      // 限流与载荷缺席也会出现在受理后的执行结果，加上包装码、超时与未知错误，
      // 都不能证明零副作用：按结果不明收场，停止自动写入；原请求载荷保留供具备
      // 完整证据且用户明确要求时的受控补交。
      await this.store.mutate(operation.operationId, ['dispatching'], current => ({ ...current, phase: 'uncertain' }))
      return { ok: false, reason: 'uncertain', reply: SUBMISSION_UNCERTAIN_TEXT }
    }
    const accepted = parseAcceptedCreation(result.value, { botId: operation.botId, channel: expectedChannel })
    if (accepted === undefined) {
      // 畸形成功包（无可信 id、通道/时刻/重放标记不符契约等）：不伪受理，结果
      // 不明，停止自动写入；原请求载荷保留供受控补交。
      await this.store.mutate(operation.operationId, ['dispatching'], current => ({ ...current, phase: 'uncertain' }))
      return { ok: false, reason: 'uncertain', reply: SUBMISSION_UNCERTAIN_TEXT }
    }
    // 受理事实的快照在首次结算时取值：首次持久化失败后的补存必须用同一份受理
    // 时刻、首次到期点与预算值拷贝，不重取当前时钟与已热更的配置。
    const acceptedAt = this.#now()
    // 业务 ready 锁定在生成回执确认可用的时刻：其后的受理落盘、通知分件的发送
    // 前落盘与 im.send 全程计入 generating_notice 分段；同键重放的进度交付与兜
    // 底句沿用同一锁定值，首次与补交的计时起点一致（实施单 §4.42）。
    const readyAtMs = this.#observer?.now()
    const firstDueAt = this.#firstDueAtOf(acceptedAt)
    const pollBudget = pollBudgetOf(this.#wait)
    const receiptApply = (current: OperationRecord): OperationRecord => ({
      ...current,
      phase: 'accepted',
      taskId: accepted.taskId,
      ...(accepted.quotaBalance === undefined ? {} : { quotaBalance: accepted.quotaBalance }),
      // 受理 id 可靠保存后立即删除重放载荷。
      replay: undefined,
      // 首次续查到期点按实际首段间隔持久化：重启恢复按剩余时间续排，而不是
      // 把受理时刻本身当到期点、重开后重排满间隔。等待配置未注入时不落值，
      // 由排程在注入后按当前间隔排定。
      wait: {
        ...current.wait,
        acceptedAt,
        nextDueAt: firstDueAt,
        // 受理时刻冻结当时的等待预算值拷贝：之后的配置热更不改变本意图的节奏。
        ...(pollBudget === undefined ? {} : { pollBudget }),
      },
    })
    let receipted = await this.store.mutate(operation.operationId, ['dispatching'], receiptApply)
    if (!receipted.ok) {
      // 有可信 ID：优先补存受理事实；补存仍失败则停止创建与后续写操作——
      // 账本停用后新确认、补交与自动交付全部拒绝，重启不重新创建。
      receipted = await this.store.mutate(operation.operationId, ['dispatching'], receiptApply)
      if (!receipted.ok) {
        this.#ready = false
        return { ok: false, reason: 'storage', reply: SUBMISSION_UNCERTAIN_TEXT }
      }
    }
    const record = receipted.record
    if (accepted.idempotentReplay) {
      // 同键重放返回的受理快照：任务早已受理，可能已推进甚至终态。不以旧
      // queued 快照发送「正在生成」，先对原 ID 只读核对一次，按真实进度或终态
      // 交付；受理事实照常保留，不恢复付费写资格。
      await this.#deliverReplayedAcceptance(record, identity, readyAtMs)
      return { ok: true, reused: false, record, reply: '' }
    }
    this.#poller.schedule(record)
    // 卸载排空（关闭）期间不再发起新通知；身份漂移由分件账本按锁定身份拦截。
    if (this.#ready && !this.#draining) {
      const notice = await this.delivery.publishTextPart(
        { ownerKey: record.operationId, sessionId: record.sessionId, identity },
        'generating_notice',
        generatingNoticeText(record.quotaBalance),
        1,
        LatencyScenes.generatingNotice,
        undefined,
        readyAtMs,
      )
      if (notice.status === 'failed') {
        // 通知失败不撤销受理；兜底句携带同一份锁定身份，身份漂移后不追发新目标。
        const fallback = await this.delivery.publishTextPart(
          { ownerKey: record.operationId, sessionId: record.sessionId, identity },
          'generating_notice',
          NOTICE_UNDELIVERED_TEXT,
          2,
          LatencyScenes.generatingNotice,
          undefined,
          readyAtMs,
        )
        void fallback
      }
    }
    return { ok: true, reused: false, record, reply: '' }
  }

  /**
   * 交付一次同键重放的受理：只读核对原任务一次，按真实事实回话。真实终态由
   * 终态交付管线（文件、链接或收尾句）按分件状态发送；仍在途按真实进度说明
   * 一次并续排后台轮询；核对没成功或归属不符按待核对口径说明，并按剩余冻结
   * 预算续排后台查询原 ID。受理事实照常保留，全程不发送「正在生成」的受理
   * 通知，也不恢复付费写资格。
   * @param record - 受理落盘后的记录。
   * @param identity - 受理入口锁定的出站身份。
   * @param readyAtMs - 生成回执确认可用时锁定的业务就绪时刻；进度交付的分段以
   *   它为起点，与首次受理的计时起点一致。
   * @returns nothing。
   */
  async #deliverReplayedAcceptance(record: OperationRecord, identity: DeliveryIdentity, readyAtMs: number | undefined): Promise<void> {
    // 手动查询不消耗冻结预算；在途任务随后按受理快照续排后台轮询。
    const latest = await this.#poller.pollNow(record.operationId)
    // 只读期间资格可能已失效：身份漂移后不再补发任何说明，记录保留供人工核对。
    if (!this.#sessionIdentityOf(record)) return
    const owner = { ownerKey: record.operationId, sessionId: record.sessionId, identity }
    if (latest === undefined || latest.wait.lastQueryError !== undefined) {
      // 核对没成功：受理事实已保存，如实说明进度待核对；按剩余冻结预算续排
      // 后台查询，让「稍后会自动再试」的说明与实际排程一致。
      this.#poller.schedule(latest ?? record)
      await this.delivery.publishTextPart(owner, 'generating_notice', QUERY_ERROR_TEXT, 1, LatencyScenes.generatingNotice, undefined, readyAtMs)
      return
    }
    if (latest.wait.terminal === undefined) {
      // 仍在途：按真实进度说明一次；续排后台轮询按受理快照的到期点继续。
      this.#poller.schedule(latest)
      await this.delivery.publishTextPart(owner, 'generating_notice', STILL_RUNNING_TEXT, 1, LatencyScenes.generatingNotice, undefined, readyAtMs)
    }
  }

  /**
   * 只读查询原任务并校验归属：执行面与许可按发起查询的操作记录取——不同会话
   * 不得借用同一任务 id 的查询通道；返回的 id 必须与请求的任务一致，机器人、
   * 种类与产物有效期字段由 {@link parseTaskView} 严格校验。不能证明归属时停止
   * 交付。
   */
  async #queryTask(taskId: string, signal: AbortSignal, record: OperationRecord): Promise<MediaTaskView> {
    if (!this.#ready) throw new MediaWorkflowError('storage_unavailable')
    const executor = this.#executors.get(record.sessionId)
    if (executor === undefined) throw new MediaWorkflowError('storage_unavailable')
    const args = { id: taskId }
    const callId = `poll:${randomUUID()}`
    const result = await this.#executeWithPermit(executor, callId, INNER_GET_TOOL, args, record.sessionId, signal)
    if (result.isError) throw new MediaWorkflowError('storage_unavailable', result.error.message)
    const view = parseTaskView(result.value, record.botId)
    if (view === undefined || view.id !== taskId) throw new MediaWorkflowError('task_ambiguous')
    return view
  }

  /**
   * 只读查询一次原任务视图；中止信号取卸载中止信号，卸载排空让在途查询立即
   * 收场。任何失败（含中止与许可缺失）都折算为 undefined，由调用方按「不能证
   * 明有效」处置。
   * @param record - 目标记录；无任务 id 时不查询。
   * @returns 校验通过的任务视图；失败或已中止时为 undefined。
   */
  async #queryTaskView(record: OperationRecord): Promise<MediaTaskView | undefined> {
    if (record.taskId === undefined) return undefined
    try {
      return await this.#queryTask(record.taskId, this.#background.signal, record)
    } catch {
      return undefined
    }
  }

  /**
   * 终态交付，也是重启续跑的入口：文件已确认只补收尾；发送在途的文件按待核对
   * 处理，不自动再发；明确失败与结果不明的文件不自动重发，复核原任务归属与产
   * 物有效期后以有效链接兜底；可发时先发文件，失败或不明的收场走同一兜底。每
   * 个会等待的动作（产物查询、文件发送）返回后都紧贴复核资格：下载、查询或发
   * 送期间换代、停止或失去原主时，不再补寄任何收尾、链接或说明，记录保留供人
   * 工核对。
   * @param record - 终态落盘成功后的记录快照。
   * @param terminal - 已落盘的终态。
   * @param videoUrl - succeeded 时的有效视频产物地址；其余终态为 undefined。
   * @param readyAtMs - 轮询器在取得可判定终态、终态落盘前锁定的单调毫秒读数；
   *   重开续跑没有读数时缺席，按入口时刻起算。
   */
  async #deliverTerminal(
    record: OperationRecord,
    terminal: NonNullable<OperationRecord['wait']['terminal']>,
    videoUrl: string | undefined,
    readyAtMs?: number,
  ): Promise<void> {
    // 可判定的任务终态已取得：终态文字与文件收尾的观测都从这里起算，其后的
    // 资格复核、产物核对与发送编排计入分段（验收单 §4.1）。后台轮询传入终态
    // 落盘前锁定的读数，终态写回落盘等待计入分段；重开续跑没有读数时按入口
    // 时刻起算。
    const terminalReadyAtMs = readyAtMs ?? this.#observer?.now()
    if (!this.#sessionIdentityOf(record)) {
      this.#options.logger?.warn(`yootun-im-weixin-video: terminal delivery for ${record.operationId} stopped; session identity changed`)
      return
    }
    const owner = { ownerKey: record.operationId, sessionId: record.sessionId }
    if (terminal.status !== 'succeeded') {
      await this.delivery.publishTextPart(owner, 'video_receipt', taskTerminalText(terminal.status, terminal.reason), 1, LatencyScenes.terminalText, undefined, terminalReadyAtMs)
      return
    }
    const filePart = this.delivery.partOf(record.operationId, 'video_file', 1)
    if (filePart?.state === 'confirmed') {
      // 文件已交付：只补未发起的收尾；重复终态不再重发。用时按首次可靠终态时
      // 刻冻结，迟到的收尾不增长已成功任务的用时。
      await this.delivery.publishTextPart(owner, 'video_receipt', videoReceiptText(elapsedMinutesOf(record.wait, this.#now())), 1, LatencyScenes.fileReceipt, undefined, terminalReadyAtMs)
      return
    }
    if (filePart !== undefined && filePart.state === 'sending') {
      // 发送仍在途：终态到达时文件分件尚未结算，不冒进给链接也不重发，待核对。
      await this.delivery.publishTextPart(owner, 'video_receipt', DELIVERY_UNCERTAIN_TEXT, 1, LatencyScenes.terminalText, undefined, terminalReadyAtMs)
      return
    }
    if (filePart !== undefined && (filePart.state === 'failed' || filePart.state === 'uncertain' || filePart.state === 'partial')) {
      // 明确失败与结果不明都不自动重发文件：复核原任务归属与产物有效期后以有效链接兜底。
      await this.#fallbackLinkAfter(record, filePart.reason, filePart.state, terminalReadyAtMs)
      return
    }
    const url = videoUrl ?? await this.#verifiedVideoUrl(record)
    if (!this.#sessionIdentityOf(record)) return
    if (url === undefined) {
      await this.delivery.publishTextPart(owner, 'video_receipt', VIDEO_UNAVAILABLE_TEXT, 1, LatencyScenes.terminalText, undefined, terminalReadyAtMs)
      return
    }
    const sent = await this.#sendVideoFile(record, url, 1)
    // 文件发送期间资格可能已失效：不再补寄收尾、链接或待核对说明。
    if (!this.#sessionIdentityOf(record)) return
    if (sent.outcome.status === 'confirmed' || sent.outcome.status === 'already_sent') {
      // 文件回执确认落地：收尾分段的观测锁定在回执取得时刻（发送路径在确认事
      // 实结算落盘前取值），其后的确认落盘等待、时长换算与发送编排计入分段
      // （验收单 §4.1 文件收尾口径）。用时按首次可靠终态时刻冻结。
      await this.delivery.publishTextPart(owner, 'video_receipt', videoReceiptText(elapsedMinutesOf(record.wait, this.#now())), 1, LatencyScenes.fileReceipt, undefined, sent.confirmedReceiptReadyAtMs)
      return
    }
    if (sent.outcome.status === 'failed' || sent.outcome.status === 'uncertain' || sent.outcome.status === 'partial') {
      // 明确失败与结果不明都不自动重发文件：复核原任务归属与产物有效期后以有
      // 效链接兜底，不沿用发送时的旧地址。
      await this.#fallbackLinkAfter(record, sent.outcome.reason, sent.outcome.status, terminalReadyAtMs)
      return
    }
  }

  /**
   * 文件未确认送达后的链接兜底：先按原 ID 只读核对原任务归属与产物有效期，按
   * 当前时刻重选产物——已更新则用真实有效的新地址，决不沿用发送时的旧地址，
   * 过期不发失效地址；链接按新尝试号发送，链接可能已更新，不与已结算尝试互撞。
   * 后台兜底对已确认送达过的链接不再重发；用户明确要求的补发（`repeat`）每次
   * 都重发最新有效地址。结果不明不断言失败，按「未能确认文件是否送达」归因；
   * 不能证明有效地址时按文件分件的结算状态收场，明确失败给产物不可用说明，结
   * 果不明保持待核对。查询与发送之间的每个间隙都紧贴复核资格，身份漂移后不再
   * 补寄任何链接或说明。
   * @param record - 终态落盘成功后的记录快照。
   * @param reason - 文件发送失败的原因；缺席按通用发送失败归因，仅明确失败使用。
   * @param state - 文件分件的结算状态；只有明确失败与结果不明进入兜底。
   * @param terminalReadyAtMs - 终态文字分段的锁定起点；产物不可用与待核对说明沿用。
   * @param options - `repeat` 为用户明确要求补发的兜底：已确认过的链接也重发。
   * @returns 链接已确认送达（含此前已确认过）时为 true。
   */
  async #fallbackLinkAfter(record: OperationRecord, reason: string | undefined, state: 'failed' | 'uncertain' | 'partial', terminalReadyAtMs: number | undefined, options: { repeat?: boolean } = {}): Promise<boolean> {
    if (options.repeat !== true && anyAttemptConfirmedOf(this, record.operationId, 'video_link')) return true
    const owner = { ownerKey: record.operationId, sessionId: record.sessionId }
    const url = await this.#verifiedVideoUrl(record)
    if (!this.#sessionIdentityOf(record)) return false
    if (url === undefined) {
      const text = state === 'failed' ? VIDEO_UNAVAILABLE_TEXT : DELIVERY_UNCERTAIN_TEXT
      await this.delivery.publishTextPart(owner, 'video_receipt', text, 1, LatencyScenes.terminalText, undefined, terminalReadyAtMs)
      return false
    }
    const cause = state === 'failed' ? linkCauseOf(reason) : '未能确认文件是否送达'
    const attempt = this.delivery.lastAttemptOf(record.operationId, 'video_link') + 1
    const outcome = await this.delivery.publishTextPart(owner, 'video_link', videoLinkFallbackText(cause, url), attempt)
    return deliveredOf(outcome)
  }

  /**
   * 续跑已取得终态的记录：按持久化分件状态继续未发起的文件、链接或收尾；
   * 已确认的分件因去重命中不再发送。
   */
  async #resumeSettledDelivery(record: OperationRecord): Promise<void> {
    const terminal = record.wait.terminal
    if (terminal === undefined || record.phase !== 'accepted') return
    if (this.#resumeInFlight.has(record.operationId)) return
    this.#resumeInFlight.add(record.operationId)
    try {
      await this.#deliverTerminal(record, terminal, undefined)
    } catch (error: unknown) {
      this.#options.logger?.warn(`yootun-im-weixin-video: delivery resume for ${record.operationId} failed: ${error instanceof Error ? error.name : 'UnknownError'}`)
    } finally {
      this.#resumeInFlight.delete(record.operationId)
    }
  }

  /** 只读核对原任务的产物有效期，返回仍有效的视频地址；不能证明有效时为 undefined。 */
  async #verifiedVideoUrl(record: OperationRecord): Promise<string | undefined> {
    const view = await this.#queryTaskView(record)
    if (view === undefined || view.status !== 'succeeded') return undefined
    return videoOutputOf(view.outputs, this.#now())
  }

  /**
   * 下载并发送视频文件；复用宿主文件系统、工作目录与大小超时校验。发送前核对
   * 会话身份与可写主聊天、登记 `sending` 分件并落盘，落盘失败不发送；落盘与
   * 实际发送之间复核最新归属——换绑、换代、换所有者或工作区后不再发起，已
   * 落盘的发送按明确未发结算。发布端抛错按结果不明结算，不悬空拒绝。回执交
   * 分件账本结算。发送分段计入观测；确认回执取得时刻（结算落盘之前）锁定收
   * 尾分段起点，随返回值透传给终态交付。
   * @param record - 目标操作记录。
   * @param url - 已核对有效的视频产物地址。
   * @param attempt - 文件分件尝试号。
   * @returns 文件分件结算与确认回执时刻锁定的收尾分段起点。
   */
  async #sendVideoFile(record: OperationRecord, url: string, attempt: number): Promise<VideoFileSendResult> {
    const owner = { ownerKey: record.operationId, sessionId: record.sessionId }
    const sendVideo = this.#sendVideoOf(record.sessionId)
    if (sendVideo === undefined || !this.#ready) {
      return { outcome: { status: 'failed', reason: 'video_send_unavailable' }, confirmedReceiptReadyAtMs: undefined }
    }
    const session = this.#sessionRecordLookup?.(record.sessionId)
    const home = session === undefined ? undefined : soleHomeBindingOf(session)
    if (home === undefined || home.chat !== record.homeChat) {
      return { outcome: { status: 'failed', reason: 'no_writable_home' }, confirmedReceiptReadyAtMs: undefined }
    }
    const name = `video-${record.operationId.slice(0, 8)}.mp4`
    const sendOperationId = sendOperationIdOf(record.operationId, 'video_file', attempt)
    const begun = await this.delivery.beginPart(owner, 'video_file', attempt, payloadDigestOf(`${url}|${name}`))
    if (!begun.ok) {
      if (begun.reason === 'already_sent') return { outcome: { status: 'already_sent' }, confirmedReceiptReadyAtMs: undefined }
      // 分件未落盘不发送：宁可待核对，不可中断后重复投递。
      return { outcome: { status: 'uncertain', reason: `delivery_not_recorded:${begun.reason}` }, confirmedReceiptReadyAtMs: undefined }
    }
    // `sending` 已落盘、尚未发起发送：再核对一次最新归属，任何变化都不得投递。
    const sessionNow = this.#sessionRecordLookup?.(record.sessionId)
    if (sessionNow === undefined || !this.#sessionIdentityOf(record)) {
      await this.delivery.settlePart(owner, 'video_file', attempt, { status: 'failed', error: 'session_identity_changed' })
      return { outcome: { status: 'failed', reason: 'session_identity_changed' }, confirmedReceiptReadyAtMs: undefined }
    }
    const segment = this.#observer?.begin(sendOperationId, 'video_file')
    segment?.markSend()
    let receipt: import('@deepseek-ai/dsh-im').ImSendResult
    try {
      receipt = await sendVideo(url, name, {
        session: sessionNow,
        operationId: sendOperationId,
        canSend: () => this.#sessionIdentityOf(record),
      })
    } catch {
      // 发布端抛错：请求可能已到平台，结果不明；按待核对结算，不悬空、不改发。
      segment?.settleReceipt('uncertain')
      return { outcome: await this.delivery.settlePart(owner, 'video_file', attempt, { status: 'uncertain', error: 'send_interrupted' }), confirmedReceiptReadyAtMs: undefined }
    }
    segment?.settleReceipt(receipt.status)
    // 文件回执取得时刻锁定收尾分段起点（确认事实结算落盘之前）：其后的结算
    // 落盘等待计入收尾分段，不移到起点之后（验收单 §4.1 文件收尾口径）。
    const confirmedReceiptReadyAtMs = receipt.status === 'confirmed' ? this.#observer?.now() : undefined
    return { outcome: await this.delivery.settlePart(owner, 'video_file', attempt, receipt), confirmedReceiptReadyAtMs }
  }

  /** 后台事件通知：仍在生成、到限暂停与查询异常各自独立去重；身份变化后不再投递。 */
  async #notifyAttention(record: OperationRecord, kind: 'still_running' | 'poll_limit' | 'query_error'): Promise<void> {
    if (!this.#sessionIdentityOf(record)) {
      this.#options.logger?.warn(`yootun-im-weixin-video: attention notice for ${record.operationId} stopped; session identity changed`)
      return
    }
    const owner = { ownerKey: record.operationId, sessionId: record.sessionId }
    const kindOf = { still_running: 'still_running_notice', poll_limit: 'poll_limit_notice', query_error: 'query_error_notice' } as const
    const text = kind === 'poll_limit' ? POLL_LIMIT_TEXT : kind === 'query_error' ? QUERY_ERROR_TEXT : STILL_RUNNING_TEXT
    await this.delivery.publishTextPart(owner, kindOf[kind], text)
  }

  /** 构造受控创建请求：通道与模型来自受理时刻冻结的配置，content 按 steps 顺序。 */
  #requestOf(operation: OperationRecord, uploaded: readonly { url: string }[], generation: GenerationTargetConfig): FrozenRequest {
    const media = operation.spec.orderedMedia.map((_media, index) => ({
      type: 'image_url',
      image_url: { url: uploaded[index]?.url ?? '' },
      role: 'reference_image',
    }) as const)
    return {
      channel: generation.channel,
      model: generation.model,
      content: [
        ...media,
        { type: 'text', text: operation.spec.prompt },
      ],
      duration: operation.spec.defaults.duration,
      resolution: operation.spec.defaults.resolution,
      ratio: operation.spec.defaults.ratio,
      generate_audio: operation.spec.defaults.generateAudio,
      watermark: operation.spec.defaults.watermark,
    }
  }

  #sessionRecordOf(sessionId: string): ImSessionRecord | undefined {
    return this.#sessionRecordLookup?.(sessionId)
  }

  #specOf(sessionId: string, versionId: string | undefined): FrozenSpec | undefined {
    const workflow = this.#workflowOf?.(versionId)
    if (workflow === undefined) return undefined
    try {
      return frozenSpecOf(this.drafts.of(sessionId), workflow)
    } catch {
      return undefined
    }
  }

  /** 会话记录、工作流解析、上传与文件发送的注入面；装配层在构造后立即提供。 */
  #sessionRecordLookup: ((sessionId: string) => ImSessionRecord | undefined) | undefined
  #workflowOf: ((versionId: string | undefined) => import('./workflow.ts').ResolvedWorkflow | undefined) | undefined
  #workbench: ((sessionId: string) => import('./tos-shared.ts').TosWorkbenchFace | undefined) | undefined
  #uploadOptions: ((sessionId: string) => TosPutOptions) | undefined
  #sendVideo: ((sessionId: string) => ((url: string, name: string, context: VideoSendContext) => Promise<import('@deepseek-ai/dsh-im').ImSendResult>) | undefined) | undefined
  #workbenchOf(sessionId: string): import('./tos-shared.ts').TosWorkbenchFace {
    const face = this.#workbench?.(sessionId)
    if (face === undefined) throw new MediaWorkflowError('uploader_not_configured')
    return face
  }
  #uploadOptionsOf(sessionId: string): TosPutOptions {
    return this.#uploadOptions?.(sessionId) ?? {}
  }
  #sendVideoOf(sessionId: string): ((url: string, name: string, context: VideoSendContext) => Promise<import('@deepseek-ai/dsh-im').ImSendResult>) | undefined {
    return this.#sendVideo?.(sessionId)
  }

  /**
   * 注入会话级宿主面；装配层构造根服务后调用，faces 里给出的成员覆盖旧值，
   * 缺席的成员保留（根装配先给会话身份，tools 角色再补齐执行面）。
   * @param faces - 会话记录查找、工作流解析、上传与文件发送的解析函数。
   * @returns nothing。
   */
  provideFaces(faces: {
    sessionRecordOf?(sessionId: string): ImSessionRecord | undefined
    workflowOf?(versionId: string | undefined): import('./workflow.ts').ResolvedWorkflow | undefined
    workbenchOf?(sessionId: string): import('./tos-shared.ts').TosWorkbenchFace | undefined
    uploadOptionsOf?(sessionId: string): TosPutOptions
    sendVideoOf?(sessionId: string): ((url: string, name: string, context: VideoSendContext) => Promise<import('@deepseek-ai/dsh-im').ImSendResult>) | undefined
  }): void {
    if (faces.sessionRecordOf !== undefined) this.#sessionRecordLookup = faces.sessionRecordOf
    if (faces.workflowOf !== undefined) this.#workflowOf = faces.workflowOf
    if (faces.workbenchOf !== undefined) this.#workbench = faces.workbenchOf
    if (faces.uploadOptionsOf !== undefined) this.#uploadOptions = faces.uploadOptionsOf
    if (faces.sendVideoOf !== undefined) this.#sendVideo = faces.sendVideoOf
    // 草稿运行时的身份面与根服务同一来源：注入面更新后恢复与保存按最新会话
    // 记录核对归属。
    this.draftRuntime?.provideSessionFaces(faces)
  }

  /**
   * 注册无新消息启动恢复的接线面；重复注册以最后一次为准。tools 角色挂载后
   * 调用，等待中的 {@link WeixinVideoOps.whenResumeFaceReady} 随即放行。注册
   * 可逆：返回的注销函数清掉本 face 且只清本 face——先注册的注销不影响后
   * 注册者，注销后 {@link WeixinVideoOps.resumeSession} 放弃接线并告警。tools
   * scope 销毁时调用注销，不留指向已卸载 scope 服务的失效引用。
   * @param face - tools 角色的恢复接线面。
   * @returns 本 face 的幂等注销函数。
   */
  provideResumeFace(face: WeixinVideoResumeFace): () => void {
    this.#resumeFace = face
    this.#resumeFaceReady.resolve()
    let active = true
    return () => {
      if (!active) return
      active = false
      if (this.#resumeFace === face) this.#resumeFace = undefined
    }
  }

  /**
   * 等待 tools 角色的恢复接线面注册，或卸载中止先到为止：动态依赖（preset 内
   * tools 角色）随原会话打开才挂载，驱动在取回原 Agent 后经这里等待接线面，
   * 不轮询、不裸计时。卸载中止时同样返回，由调用方检查中止信号收场。
   * @returns nothing。
   */
  async whenResumeFaceReady(): Promise<void> {
    if (this.#resumeFace !== undefined || this.backgroundSignal.aborted) return
    const ready = this.#resumeFaceReady.promise
    await new Promise<void>(resolve => {
      const onAbort = (): void => {
        this.backgroundSignal.removeEventListener('abort', onAbort)
        resolve()
      }
      this.backgroundSignal.addEventListener('abort', onAbort)
      void ready.then(() => {
        this.backgroundSignal.removeEventListener('abort', onAbort)
        resolve()
      })
    })
  }

  /**
   * 为一个原会话接线启动恢复执行面：重复扫描或已有活跃执行面时不覆盖——在途
   * 的旧接线是活跃执行面，旧异步不得替换它。接线面缺席（tools 角色未挂载）或
   * 接线失败时告警放弃该会话，记录保留供人工核对，不做部分接线。
   * @param sessionId - 原托管会话 id。
   * @param agent - 经原会话 id 取得的原 Agent。
   * @returns nothing。
   */
  resumeSession(sessionId: string, agent: Agent): void {
    if (this.#executors.has(sessionId)) return
    const face = this.#resumeFace
    if (face === undefined) {
      this.#options.logger?.warn(`yootun-im-weixin-video: startup resume skipped for session ${sessionId}; the tools role has not mounted`)
      return
    }
    try {
      face.attach(sessionId, agent)
    } catch (error: unknown) {
      this.#options.logger?.warn(`yootun-im-weixin-video: startup resume failed for session ${sessionId} (${error instanceof Error ? error.name : 'UnknownError'})`)
    }
  }

  /** 会话身份恢复裁决：与启动恢复共用同一规则，含代次、归属摘要与唯一可写主。 */
  #identityVerdictOf(record: OperationRecord): 'resumable' | 'retired' {
    const session = this.#sessionRecordLookup?.(record.sessionId)
    if (session === undefined) return 'retired'
    return recoveryVerdictOf(record, session, this.#options.agentPreset)
  }

  /**
   * 会话是否已退役或身份漂移：会话有记录而没有任何一条属于当前身份时为真。
   * 按逐条恢复裁决判断，不以首条代表全会话——首条是当前身份的拒绝记录、后续
   * 是其他身份的终态时，会话并未退役，只是空闲投影必须把旧身份事实滤掉。
   */
  #sessionRetiredOf(sessionId: string): boolean {
    const records = this.store.ofSession(sessionId)
    if (records.length === 0) return false
    return records.every(record => this.#identityVerdictOf(record) !== 'resumable')
  }

  /** 交付与通知前的最新归属核对：存储可用、未中止卸载，且原会话身份未变化。 */
  #sessionIdentityOf(record: OperationRecord): boolean {
    return this.#ready && !this.#background.signal.aborted && this.#identityVerdictOf(record) === 'resumable'
  }

  #now(): number {
    return this.#options.now?.() ?? Date.now()
  }

  /** 原请求重放载荷的保留时长。 */
  get #requestTtlMs(): number {
    return this.#options.requestTtlMs ?? DEFAULT_REQUEST_TTL_MS
  }

  /** 受理后的首次续查到期点：受理时刻加首段间隔；等待配置未注入时为 undefined。 */
  #firstDueAtOf(now: number): number | undefined {
    const interval = this.#wait?.pollIntervalSeconds
    return interval === undefined ? undefined : now + interval * 1000
  }
}

/** 一次确认的稳定结果。 */
export type ConfirmOutcome =
  | { readonly ok: true; readonly reused: boolean; readonly record: OperationRecord; readonly reply: string }
  | {
    readonly ok: false
    readonly reason: 'no_authority' | 'identity' | 'stale' | 'not_shown' | 'draft_incomplete' | 'storage' | 'upload' | 'cancelled' | 'rejected' | 'uncertain' | 'idempotency' | 'staged_invalid'
    /**
     * 明确拒绝时在拿到可判定结果、rejected 写回之前锁定的分段起点单调毫秒读数；
     * 工具层用它让拒绝说明的分段覆盖拒绝落盘等待（验收单 §4.1）。内部观测值，
     * 不进模型可见结果；缺席时调用方按结算返回时刻起算。
     */
    readonly readyAtMs?: number
    readonly reply: string
  }

/** 原键原参补交的稳定结果；资格不成立或再次不明时都不自动重写。 */
export type RetryOriginalOutcome =
  | { readonly ok: true; readonly record: OperationRecord; readonly reply: string }
  | {
    readonly ok: false
    readonly reason: 'no_target' | 'ambiguous' | 'not_replayable' | 'identity' | 'storage' | 'busy' | 'uncertain' | 'rejected' | 'idempotency'
    readonly reply: string
  }

/** 原请求重放载荷的默认保留时长。 */
const DEFAULT_REQUEST_TTL_MS = 7_200_000

/** 文件送达不明的待核对整句；发送期间中断或回执不明时使用。 */
const DELIVERY_UNCERTAIN_TEXT = '视频发送结果待核对；请回复「查进度」让我再确认一次。'

/** 主动提供的链接没有发送成功时的整句；请用户稍后再要一次。 */
const LINK_NOT_SENT_TEXT = '链接没有发送成功；请稍后再要一次。'

/** 主动提供的链接已确认送达时的整句；不携带链接本身。 */
const LINK_SENT_TEXT = '链接已发送给您，请查收。'

/** 补发失败后链接兜底已送达时的整句；说明文件未发出、链接已补。 */
const RESEND_LINK_FALLBACK_TEXT = '视频文件没有发送成功，已把查看链接发给您，请查收。'

/** 展示版本已推进时的重新确认整句；确认资格与派发闸门共用。 */
const STALE_SUMMARY_TEXT = '整理结果已更新，请以最新一条核对单为准重新确认。'

/** 草稿记录的模板不在当前配置内时的整句：模板已失效，补图无效，须重新核对。 */
const TEMPLATE_UNAVAILABLE_TEXT = '模板或生成参数已更新，之前的整理结果已失效；请让我重新发送整理结果，您核对后再确认。'

/** 存在更新入站时先让最新输入被理解的整句；确认资格与派发闸门共用。 */
const NEW_INBOUND_TEXT = '您有新的消息还没处理完，我先等您说完；需要生成时请重新核对并确认。'

/** 派发前会话身份（代次或可写主聊天）变化时的整句；明确本次没有提交。 */
const IDENTITY_CHANGED_TEXT = '当前会话身份已变化，本次没有提交；请重新核对后再试。'

/** 派发前执行信号已取消时的整句；明确没有生成任务。 */
const DISPATCH_CANCELLED_TEXT = '本次提交已取消，没有生成任务；需要时请重新确认。'

/** 派发前执行面注销或被替换时的整句；创建请求未发出，明确本次没有提交。 */
const EXECUTOR_UNAVAILABLE_TEXT = '当前会话的生成通道已关闭，本次没有提交；请重新核对后再试。'

/** 补交资格在落盘后失效的整句：不写第二次，保留原未决待核对。 */
const REPLAY_GATE_BLOCKED_TEXT = '这次重试没有执行：任务资格已发生变化，请先回复「查进度」核对，不要重复提交。'

/** 幂等处理中的核对指引；T 正在处理同一键，重放与换键都禁止。 */
const IDEMPOTENCY_IN_PROGRESS_TEXT = '上一次相同的提交还在处理中，请稍后回复「查进度」核对，不要重复提交。'

/** 幂等参数冲突的核对指引；同键异参被 T 拒绝，不换键重发。 */
const IDEMPOTENCY_CONFLICT_TEXT = '这次提交与之前一次的参数不一致，已被拒绝；请重新核对整理结果后再确认。'

/**
 * 按幂等结构化码给出核对指引：处理中、参数冲突与结果未知分开说明；其余取值
 * （含 undefined）按结果未知口径。
 * @param code - canonical 分类器读出的幂等回执码。
 * @returns 用户可理解的中文整句。
 */
function idempotencyReplyOf(code: string | undefined): string {
  if (code === 'IDEMPOTENCY_IN_PROGRESS') return IDEMPOTENCY_IN_PROGRESS_TEXT
  if (code === 'IDEMPOTENCY_CONFLICT') return IDEMPOTENCY_CONFLICT_TEXT
  return SUBMISSION_UNCERTAIN_TEXT
}

/**
 * 读取等待配置的冻结预算快照：四字段的值拷贝，与配置对象解耦。
 * @param wait - 已解析的等待配置；根服务装配缺席时为 undefined。
 * @returns 值拷贝；未注入时为 undefined。
 */
function pollBudgetOf(wait: ResolvedWait | undefined): PollBudget | undefined {
  if (wait === undefined) return undefined
  return {
    pollIntervalSeconds: wait.pollIntervalSeconds,
    maxPolls: wait.maxPolls,
    continuationIntervalSeconds: wait.continuationIntervalSeconds,
    continuationMaxPolls: wait.continuationMaxPolls,
  }
}

/** 派发前存储不可用的整句；本次未提交，不声称可能已占用次数。 */
const STORAGE_UNAVAILABLE_TEXT = '生成服务暂时不可用，请稍后再试；本次没有提交。'

/** 查询异常的待核对整句；归属不能证明或查询失败时使用。 */
const QUERY_ERROR_TEXT = '进度核对暂时没有成功，稍后会自动再试；也可以回复「查进度」。'

/** 指明的目标没有对应记录时的进度整句；同步与查询后投影共用。 */
const PROGRESS_TARGET_MISSING_TEXT = '没有这条任务的进行中记录；请回复「查进度」查看当前任务。'

/** 多个进行中任务且未指明目标时的进度整句；同步与查询后投影共用。 */
const PROGRESS_AMBIGUOUS_TEXT = '当前有多个视频任务在进行，请先说明要查哪一个。'

/** 多条已终态记录且未指明目标时的进度整句；不按会话序猜最新一条。 */
const PROGRESS_TERMINAL_AMBIGUOUS_TEXT = '当前有多条已完成的视频任务，请说明要查哪一条。'

/** 当前身份下没有任何任务时的进度整句：明确只覆盖本次对话，不引导跨会话查询。 */
const PROGRESS_SESSION_EMPTY_TEXT = '本次对话里目前没有正在进行的视频任务；这里只能查到本次对话里的任务。'

/** 会话退役或身份漂移后手动查询的整句：不读取旧任务，也不按旧快照声称进度。 */
const PROGRESS_IDENTITY_CHANGED_TEXT = '当前会话身份已变化，这条任务已停止自动查询；请先人工核对生成结果，不要重复确认。'

/** 分件变更允许的全部相位；分件状态与提交相位独立推进。 */
const ALL_OPERATION_PHASES: readonly OperationRecord['phase'][] = Object.freeze(['claimed', 'uploading', 'prepared', 'dispatching', 'accepted', 'rejected', 'uncertain'])

/**
 * 把一个分件的最新状态合并进持久化分件列表；同键（种类 + 尝试号）替换，新键
 * 追加，保持插入顺序。
 */
function replacePartOf(parts: OperationRecord['parts'], part: OperationRecord['parts'][number]): OperationRecord['parts'] {
  const index = parts.findIndex(item => item.sendOperationId === part.sendOperationId)
  if (index === -1) return [...parts, part]
  return parts.map((item, position) => position === index ? part : item)
}

/** 受理回执的一致性参照：原绑定机器人与本次实际发出的创建请求通道。 */
export interface AcceptedCreationReference {
  /** 原绑定机器人 id；回执带 robotId 时必须一致。 */
  readonly botId: string
  /** 原创建请求的 channel；回执 channel 必须一致。 */
  readonly channel: string
}

/** 一次可信受理的解析产物。 */
export interface AcceptedCreation {
  /** 服务端任务 id：非空白字符串。 */
  readonly taskId: string
  /** 机器人剩余次数快照；回执缺席或数值无效时为 undefined，仅不显示额度行。 */
  readonly quotaBalance: number | undefined
  /** 是否同键重放返回的受理快照；T 契约要求恒为布尔。 */
  readonly idempotentReplay: boolean
}

/** T 创建回执 `created_at` 的形态：ISO 8601 日期时间，必须带时区（Z 或 ±HH:MM）。 */
const ISO_DATETIME_WITH_TZ = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(?:Z|[+-]\d{2}:\d{2})$/u

/**
 * 校验创建回执的受理时刻：必须是 {@link ISO_DATETIME_WITH_TZ} 形态、可解析且
 * 日历真实的时刻。`not-a-time`、缺时区标记与 2 月 30 日这类 JS Date 会静默
 * 进位的输入都按畸形拒绝，与 T 侧 pydantic 的日历校验对齐。
 * @param value - 回执里的 created_at 字段。
 * @returns 可信时为 true。
 */
function creationTimestampOf(value: unknown): boolean {
  if (typeof value !== 'string') return false
  const match = ISO_DATETIME_WITH_TZ.exec(value)
  if (match === null || Number.isNaN(new Date(value).getTime())) return false
  // 正则保证前六个捕获组在场；Number 把不可能缺席的组统一按 NaN 拒绝。
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const hour = Number(match[4])
  const minute = Number(match[5])
  const second = Number(match[6])
  const fraction = match[7]
  const millis = fraction === undefined ? 0 : Number(`${fraction}000`.slice(0, 3))
  // 按 UTC 重构再比对分量：静默进位（如 2 月 30 日）会使分量不再守恒。时区
  // 偏移只影响绝对时刻，不参与日历真实性判断。
  const rebuilt = new Date(Date.UTC(year, month - 1, day, hour, minute, second, millis))
  return rebuilt.getUTCFullYear() === year && rebuilt.getUTCMonth() === month - 1 && rebuilt.getUTCDate() === day
    && rebuilt.getUTCHours() === hour && rebuilt.getUTCMinutes() === minute && rebuilt.getUTCSeconds() === second
}

/**
 * 解析创建受理出参：结构可信才受理，任一校验不成立都视为畸形成功、不伪受理。
 * 任务 id 必须是非空白字符串；channel 与原请求一致；kind 为 video、status 为
 * 受理瞬间的 queued；created_at 是带时区的真实时刻；idempotentReplay 必须是
 * 布尔（T 契约恒有值）；回执若带 robotId 则必须与原绑定一致（T 契约本身无此
 * 字段，出现即按附加断言核对）。额度快照只投影有效非负整数，无效时不显示。
 * @param value - 内部创建工具的 canonical 成功值。
 * @param reference - 原机器人与原请求通道的一致性参照。
 * @returns 任务 id、额度快照与重放标记；结构无效时为 undefined。
 */
export function parseAcceptedCreation(value: JsonValue, reference: AcceptedCreationReference): AcceptedCreation | undefined {
  if (!isJsonObject(value)) return undefined
  const structured = value.structuredContent
  if (!isJsonObject(structured)) return undefined
  const taskId = structured.id
  if (typeof taskId !== 'string' || taskId.trim() === '') return undefined
  if (structured.kind !== 'video') return undefined
  if (structured.status !== 'queued') return undefined
  if (structured.channel !== reference.channel) return undefined
  if (typeof structured.idempotentReplay !== 'boolean') return undefined
  if (!creationTimestampOf(structured.created_at)) return undefined
  const robotId = structured.robotId
  if (robotId !== undefined && !(typeof robotId === 'string' && robotId === reference.botId)) return undefined
  const quota = structured.robotQuota
  let quotaBalance: number | undefined
  if (isJsonObject(quota)) {
    const balance = quota.balance
    if (typeof balance === 'number' && Number.isSafeInteger(balance) && balance >= 0) quotaBalance = balance
  }
  return { taskId, quotaBalance, idempotentReplay: structured.idempotentReplay }
}

/**
 * 解析任务查询出参并校验归属：机器人 id 必须存在且与原记录一致，状态必须是
 * 七种业务状态之一（服务端没有 `paused` 状态），id、kind 或归属不符时停止交付。
 * @param value - 内部查询工具的 canonical 成功值。
 * @param expectedBotId - 原绑定机器人 id。
 * @returns 任务视图；结构无效或归属不符时为 undefined。
 */
export function parseTaskView(value: JsonValue, expectedBotId: string): MediaTaskView | undefined {
  if (!isJsonObject(value)) return undefined
  const structured = value.structuredContent
  if (!isJsonObject(structured)) return undefined
  const id = structured.id
  if (typeof id !== 'string' || id === '') return undefined
  if (structured.kind !== 'video') return undefined
  const robotId = structured.robotId
  if (typeof robotId !== 'string' || robotId === '' || robotId !== expectedBotId) return undefined
  const status = structured.status
  const validStatuses = ['queued', 'running', 'succeeded', 'failed', 'cancelled', 'expired', 'unknown'] as const
  if (typeof status !== 'string' || !validStatuses.includes(status as (typeof validStatuses)[number])) return undefined
  const outputs = Array.isArray(structured.outputs)
    ? structured.outputs.flatMap(item => {
      if (!isJsonObject(item)) return []
      const type = item.type
      const url = item.url
      if (typeof type !== 'string' || typeof url !== 'string') return []
      const expiresAt = item.expires_at
      // 有效期字段只接受 ISO 字符串或显式 null；其他类型是畸形响应，从严把该
      // 产物视为不可用，不得按「无证据」当作仍有效来投递。
      if (expiresAt !== null && typeof expiresAt !== 'string') return []
      return [{ type, url, expiresAt: expiresAt }]
    })
    : undefined
  const error = structured.error
  const errorCode = isJsonObject(error) && typeof error.code === 'string' ? error.code : undefined
  return {
    id,
    kind: 'video',
    robotId,
    status: status as MediaTaskView['status'],
    ...(outputs === undefined ? {} : { outputs }),
    ...(errorCode === undefined ? {} : { errorCode }),
  }
}

/** 按发送失败原因选择链接兜底文案的原因段；未知原因用通用发送失败。 */
function linkCauseOf(reason: string | undefined): '视频文件太大，无法直接发送' | '视频下载未成功' | '文件上传未成功' | '文件发送未成功' {
  if (reason === undefined) return '文件发送未成功'
  if (/upload cap|upload failed|media upload/iu.test(reason)) return '文件上传未成功'
  if (/download/iu.test(reason)) return '视频下载未成功'
  if (/too large|size/iu.test(reason)) return '视频文件太大，无法直接发送'
  return '文件发送未成功'
}

/** 任务已成功但交付尚未确认时的进度整句；区分「已生成」与「已送达」。 */
const DELIVERING_TEXT = '视频已生成，正在发送给您；若长时间未收到，可回复「补发视频」或「要链接」。'

/** 只发过链接且链接已确认送达时的进度整句；不引导查收文件。 */
const LINK_DELIVERED_PROGRESS_TEXT = '视频已生成，查看链接已发送给您；如需重新发送文件，请回复「补发视频」。'

/** 已成功但没有任何确认交付且兜底说明已发出时的进度整句；引导主动补发或要链接。 */
const UNDELIVERED_PROGRESS_TEXT = '视频已生成，但还没能确认您已收到；请回复「补发视频」让我再发一次，或回复「要链接」获取查看链接。'

/**
 * 读取一条已终态意图的交付事实：任一尝试的文件分件已确认送达为 `file`，文件
 * 未确认而任一尝试的链接分件已确认送达为 `link`，其余为 `pending`。终态说明
 * 只承载文字，不构成交付证据。进度投影用它区分「已发文件」「仅发链接」与
 * 「仍在交付」，补发的文件与主动提供的链接按尝试号遍历同样计入。
 * @param ops - 宿主编排根服务。
 * @param operationId - 意图 id。
 * @returns 交付事实。
 */
export function deliveryFactOf(ops: WeixinVideoOps, operationId: string): 'file' | 'link' | 'pending' {
  if (anyAttemptConfirmedOf(ops, operationId, 'video_file')) return 'file'
  if (anyAttemptConfirmedOf(ops, operationId, 'video_link')) return 'link'
  return 'pending'
}

/** 读取一个分件种类的任一尝试是否已确认送达。 */
function anyAttemptConfirmedOf(ops: WeixinVideoOps, operationId: string, kind: DeliveryPartKind): boolean {
  const last = ops.delivery.lastAttemptOf(operationId, kind)
  for (let attempt = 1; attempt <= last; attempt += 1) {
    if (ops.delivery.partOf(operationId, kind, attempt)?.state === 'confirmed') return true
  }
  return false
}

/**
 * 任务用时的分钟数：已落盘终态的记录按首次可靠终态时刻冻结，之后的查询、重
 * 启与补发不再增加用时；终态时刻缺席的旧记录没有可信终值，省略时长。仍在等
 * 待的任务按当前时刻实时计算。
 * @param wait - 操作记录的等待状态。
 * @param now - 当前时刻；未终态时用时的终点。
 * @returns 用时分钟数；非正数或无可信终值时为 undefined。
 */
function elapsedMinutesOf(wait: OperationRecord['wait'], now: number): number | undefined {
  const end = wait.status === 'terminal' ? wait.terminalAt : now
  if (end === undefined) return undefined
  const minutes = Math.floor((end - wait.acceptedAt) / 60_000)
  return Number.isFinite(minutes) && minutes > 0 ? minutes : undefined
}

/**
 * 主绑定的唯一可写解析：返回唯一的可写主绑定；没有或多条并存时不选定目标——
 * 从中挑选一条会凭空认定出站身份，创建、查询与投递都不得进行。
 * @param record - 托管会话记录。
 * @returns 唯一的可写主绑定；缺席或多条并存时为 undefined。
 */
function soleHomeBindingOf(record: ImSessionRecord): ImBinding | undefined {
  const homes = record.bindings.filter(binding => binding.home === true && binding.writable)
  return homes.length === 1 ? homes[0] : undefined
}

/** 主绑定聊天键解析：只取唯一可写主绑定，没有或多条并存时视为身份不可核实。 */
function homeChatOf(record: ImSessionRecord): string | undefined {
  return soleHomeBindingOf(record)?.chat
}

/**
 * 从宿主会话记录固化一次编排入口的出站身份，口径与分件账本的现场锁定一致：
 * 会话记录 id、代次、可写主绑定聊天与归属材料（任一成分缺席时不固化，与记录
 * 缺席同待遇）。受理通知与兜底句都以这份锁定身份投递；创建与等待期间身份变化
 * 后不再向任何目标发送。
 * @param record - 确认入口读取的宿主会话记录。
 * @returns 出站身份的值拷贝。
 */
function deliveryIdentityOf(record: ImSessionRecord): DeliveryIdentity {
  const composition = record.composition
  return {
    sessionId: String(record.sessionId),
    generation: record.generation,
    chat: soleHomeBindingOf(record)?.chat,
    ownership: record.owner === undefined || record.key === undefined || composition?.cwd === undefined || composition?.agentPreset === undefined
      ? undefined
      : sessionOwnershipOf(record),
  }
}

/**
 * 在根上下文装配根服务；存储域可用时持久化操作记录并启动恢复，缺席时仅进程
 * 内存活并保留告警。读入失败不阻止挂载：账本停用，创建与自动交付停止。
 * @param ctx - 根插件上下文。
 * @param deliveryHost - 分件交付的宿主发送面；发送时刻才解析 IM 服务。
 * @param options - 根服务选项；wait 由 tools 角色接入时注入。
 * @returns 已挂载的根服务与按需等待的读入完成句柄。
 */
export function mountWeixinVideoOps(ctx: Context, deliveryHost: DeliveryHost, options: WeixinVideoOpsOptions): WeixinVideoOps {
  const ops = new WeixinVideoOps(deliveryHost, options)
  const loaded = ops.load().then(summary => {
    if (summary.isolated > 0) {
      ctx.logger.warn('yootun-im-weixin-video: %d operation record(s) failed payload validation and were kept unwritable', summary.isolated)
    }
  }).catch((error: unknown) => {
    ctx.logger.warn('yootun-im-weixin-video: operation store unavailable, creation and auto delivery stopped: %s',
      error instanceof Error ? error.name : 'UnknownError')
  })
  ctx.effect(() => async () => {
    await loaded
    await ops.dispose()
  }, 'yootun-im-weixin-video: dispose operation supervision on unload')
  return ops
}

/** resolvedWaitOf 的再导出；装配层经它解析等待配置。 */
export { resolvedWaitOf }

/** 供工具层读取的到达记录类型。 */
export type { ArrivalRecord }

/** 汇总展示分件的发送入口：草稿 owner 键按会话与版本派生。 */
export function draftOwnerKeyOf(sessionId: string, revision: number): string {
  return `draft:${sessionId}:${revision}`
}

/** 分件摘要一致性核对入口；测试与恢复路径使用。 */
export { sendOperationIdOf, payloadDigestOf }
