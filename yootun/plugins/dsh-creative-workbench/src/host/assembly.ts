/**
 * 创作台 Host 装配（实施单 §3.5）：把严格授权代次服务、员工代次生命周期与真
 * 实业务面组合成两个同源路由的按票依赖。核心缝是「按开工原票选取」——路由层
 * verify 签发原票后，本模块的工厂用**同一张票**打开（或合并）该员工代次的会
 * 话（{@linkcode CreativeLifecycle.openFor} 只消费传入票据），全程不重取当前
 * 授权，因此等待期间换人、撤权或卸载的旧请求要么以稳定
 * `CREATIVE_ACCESS_UNAVAILABLE` 结束，要么在既有代次实例上照常完成、由路由交
 * 付前复核与 handlers 的开工复核拦截交付；本模块每个 await 之后复核原票，迟
 * 到结果绝不进入新代次。付费动作前置检查（实施单默认面）：部署未批准任何下
 * 载来源时创建在登记与任何通道调用之前拒绝（产物无法按承诺保存本机，不允许
 * 产生无法挽回的费用），批量受理默认关闭时多张意图同样前置拒绝——两条拒绝
 * 都是零登记、零解码、零通道调用的确定路径。部署未批准下载来源时产物下载器
 * 是 fail-closed 实现：每次下载按稳定文件错误失败，绝不放行任何来源。全部状
 * 态在工厂闭包内（模块顶层无可变状态）；本模块不持定时器、不发网络请求。
 * @module
 */
import { findModelEntry, OPENAI_CHANNEL } from './catalog.ts'
import { createCreativeHandlers } from './handlers.ts'
import { CreativeFileError, type CreativeFileDownloader } from './files.ts'
import type { CreativeEmployeeSession, CreativeLifecycle } from './lifecycle.ts'
import type { CreativeMediaConnector } from './media.ts'
import type { CreateActionArgs, CreativeHandlerPayload, CreativeRouteHandlers } from './protocol.ts'
import type { CreativeActionRouteDeps, CreativeFileRouteDeps } from './route.ts'
import type { CreativeImageDecoder, CreativeReferenceNormalizer } from './references.ts'
import type { CreativeConfig } from './config.ts'
import type { CreativeAccessService, CreativeAccessTicket } from '../identity.ts'

// ---------------------------------------------------------------------------
// 会话选取失败与产物下载器的禁用实现。
// ---------------------------------------------------------------------------

/**
 * 按原票选取会话失败的稳定错误：kit 经 `safeCode` 把白名单码投影为 200 的
 * `CREATIVE_ACCESS_UNAVAILABLE` 响应；消息只描述状态，不含员工、路径或上游值。
 */
class CreativeSessionUnavailableError extends Error {
  /** Fixed stable code; the route layer projects it to the access-unavailable reason. */
  readonly code = 'CREATIVE_ACCESS_UNAVAILABLE'

  /** @param message - static diagnostic text without caller-provided values. */
  constructor(message: string) {
    super(message)
    this.name = 'CreativeSessionUnavailableError'
  }
}

/**
 * 部署未批准任何下载来源时的产物下载器：每次下载都按稳定下载失败结束
 * （`downloadsEnabled=false` 表达的部署事实），绝不放行任何来源。失败语义与
 * 真实下载失败一致（槽位保存失败、可经 `retrySave` 重试），消息不含 URL、
 * 路径或图片内容。
 * @returns the fail-closed downloader; every download rejects with the stable download-failure code.
 */
export function createFailClosedDownloader(): CreativeFileDownloader {
  return {
    download(): Promise<never> {
      return Promise.reject(new CreativeFileError('CREATIVE_SAVE_DOWNLOAD_FAILED', 'product downloads are not enabled in this deployment'))
    },
  }
}

// ---------------------------------------------------------------------------
// 路由装配。
// ---------------------------------------------------------------------------

/** 路由装配的输入：授权服务、生命周期、参考图解码面与解析后的部署配置。 */
export interface CreativeRouteAssemblyInput {
  /** 严格授权代次服务（路由开工 verify 与 handlers 的授权缝同源）。 */
  readonly access: CreativeAccessService
  /** 员工代次生命周期（按票据打开或合并该代次的图库、创建链与跟踪实例）。 */
  readonly lifecycle: CreativeLifecycle
  /** 参考图解码面（真实 codecs 的 `referenceDecoder`；handlers 输入校验消费）。 */
  readonly referenceDecoder: CreativeImageDecoder
  /** 参考图安全预处理面（真实 codecs 的 `referenceNormalizer`；图库原件等比缩小压缩）。 */
  readonly referenceNormalizer: CreativeReferenceNormalizer
  /** 解析后的部署配置（预算、参考上限与付费前置开关的唯一事实来源）。 */
  readonly config: CreativeConfig
  /** 连接器最小 face（handlers 的只读核实工具调用消费；与 lifecycle 同源）。 */
  readonly connector: CreativeMediaConnector
}

/** 两个同源路由的按票依赖（`createCreativeRouteHandler` / `createCreativeFileRouteHandler` 直消费）。 */
export interface CreativeRouteAssembly {
  /** action 路由依赖：按原票选取业务 handlers 的工厂与请求体上限。 */
  readonly actionDeps: CreativeActionRouteDeps
  /** 文件路由依赖：按原票选取受控读取源的工厂。 */
  readonly fileDeps: CreativeFileRouteDeps
}

/**
 * 创建动作的部署面前置拦截（付费动作前强制检查；本模块是唯一拦截点）：部署
 * 未批准任何下载来源 → 创建整体不可用（产物无法按承诺保存本机，不允许产生
 * 无法挽回的费用）；`downloads.openaiHost` 未配置 → GPT（openai 通道）创建
 * 拒绝（产物没有可下载的批准域，先付费后失败不可接受）；批量受理默认关闭 →
 * 多张意图拒绝。三条都在业务裁决、意图登记与任何通道调用之前返回稳定拒绝
 * ——零登记、零解码、零 MCP 调用；直调同源路由同样命中本拦截（唯一拦截点）。
 * handlers 的同名开关只管 bootstrap 展示投影，不做运行时拦截。
 * @param args - the validated create arguments.
 * @param config - the resolved deployment config.
 * @returns the stable rejection payload, or `null` when the paid action may proceed.
 */
function paidActionRejection(args: CreateActionArgs, config: CreativeConfig): CreativeHandlerPayload | null {
  if (!config.downloads.downloadsEnabled) {
    return {
      status: 'error',
      reason: 'CREATIVE_CREATION_UNAVAILABLE',
      detail: 'image creation is unavailable until this deployment approves download sources',
    }
  }
  if (config.downloads.openaiHost === null && findModelEntry(args.model)?.channel === OPENAI_CHANNEL) {
    return {
      status: 'error',
      reason: 'CREATIVE_CREATION_UNAVAILABLE',
      detail: 'the openai channel is not enabled in this deployment',
    }
  }
  if (!config.batchEnabled && args.count > 1) {
    return {
      status: 'error',
      reason: 'CREATIVE_BATCH_DISABLED',
      detail: 'multi-image requests are not enabled in this deployment',
    }
  }
  return null
}

/**
 * 组装两个同源路由的按票依赖：每个 action 与每次文件读取都按开工原票打开该
 * 员工代次的会话（同代次合并为既有实例），handlers 以会话内的真实图库、创建
 * 链与跟踪组装；create 动作在调用 {@linkcode createCreativeHandlers} 产物之前
 * 过部署面前置拦截（唯一拦截点）。装配同时把 `creationEnabled` 与
 * `batchEnabled` 传入 handlers，供 bootstrap 投影展示（本模块不重复投影）。
 * 本工厂不持状态、不缓存会话（生命周期负责同代次合并与失效收尾）。
 * @param input - 授权服务、生命周期、参考图解码面与部署配置。
 * @returns the route deps for both same-origin routes.
 */
export function createCreativeRouteAssembly(input: CreativeRouteAssemblyInput): CreativeRouteAssembly {
  const { access, lifecycle, referenceDecoder, referenceNormalizer, config, connector } = input

  /**
   * 按开工原票打开（或合并）该员工代次的会话：openFor 只消费传入票据——同代
   * 次并发合并、票据失效返回 null；打开期间的每个 await 由生命周期内部复核。
   * 返回前再复核一次原票，覆盖「打开落定后、本续段开始前」的失效窗口：失效
   * 即抛稳定授权不可用，绝不把会话交给已失效的请求。
   */
  async function openSessionFor(ticket: CreativeAccessTicket): Promise<CreativeEmployeeSession> {
    const session = await lifecycle.openFor(ticket)
    if (session === null || !ticket.isCurrent()) {
      throw new CreativeSessionUnavailableError('the requesting access ticket is no longer current')
    }
    return session
  }

  const actionDeps: CreativeActionRouteDeps = {
    access,
    handlers: async (ticket) => {
      const session = await openSessionFor(ticket)
      const handlers: CreativeRouteHandlers = createCreativeHandlers({
        ticket: session.ticket,
        access,
        gallery: session.gallery,
        runs: session.runService,
        tracker: session.tracker,
        connector,
        decoder: referenceDecoder,
        normalizer: referenceNormalizer,
        limits: config.references,
        budget: config.requests.budget,
        creationEnabled: config.downloads.downloadsEnabled,
        batchEnabled: config.batchEnabled,
        openaiEnabled: config.downloads.openaiEnabled,
      })
      // 部署面前置拦截在业务裁决之前：拒绝路径零登记、零解码、零通道调用。
      return {
        ...handlers,
        create: async (args) => paidActionRejection(args, config) ?? handlers.create(args),
      }
    },
    maxBodyBytes: config.requests.maxActionBodyBytes,
  }

  const fileDeps: CreativeFileRouteDeps = {
    access,
    // 受控读取源就是该员工代次的图库实例：归属、删除标记与缺件都在租约内裁决。
    files: async (ticket) => (await openSessionFor(ticket)).gallery,
  }

  return { actionDeps, fileDeps }
}
