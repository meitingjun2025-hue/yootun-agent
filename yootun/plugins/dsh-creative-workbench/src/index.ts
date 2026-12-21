/**
 * 创作台插件 Host 半（实施单 §2.7/§3.5）：装配严格授权代次服务并 provide
 * `ctx.yootunCreativeAccess`——解析消费 `@yootun/dsh-workbench-access` 根导出的
 * `resolveCreativeEmployee`（身份只来自网关侧，不经浏览器、不走 Host HTTP 自
 * 调），失效消费连接器 `onInvalidate`（凭证换代、传输失效、卸载的同步通知）。
 * W5 Host 入口：`apply` 首行经 `resolveCreativeConfig` 严格解析部署配置（唯一
 * 默认值入口，misconfiguration fails loud），以真实编解码组件与产物下载器组装
 * 员工代次生命周期，并经 `webServer.register({kind:'exact'})` + Cordis effect
 * 注册与撤销两个同源地址（action 路由与受控二进制路由）。路由的业务 handlers
 * 与文件读取源按开工原票选取（装配层打开对应员工代次的会话，绝不重取当前授
 * 权跟随换人）；创建动作在付费调用前过部署面前置检查（未批准下载来源与批量
 * 受理默认关闭都在登记前拒绝）。卸载按 §3.5 顺序有界收尾：先关入口（路由撤
 * 销），再令代次无效、按预算排空在途分发，最后取消在途动作并释放单写者锁。
 * Cookie / 本地路径 / Key 不进日志。
 * @module @yootun/dsh-creative-workbench
 */
import type { Effect } from '@deepseek-ai/cordis'
import type { ConnectorInvalidationReason } from '@yootun/dsh-workbench-mcp'
import { resolveCreativeEmployee, type AccessFace } from '@yootun/dsh-workbench-access'
import { createTaskRegistry, type TaskRegistry } from '@yootun/dsh-workbench-host-kit'
import { createFailClosedDownloader, createCreativeRouteAssembly } from './host/assembly.ts'
import { createCreativeImageCodecs, REFERENCE_SOURCE_PIXEL_CEILING } from './host/codec.ts'
import { resolveCreativeConfig, type CreativeConfig } from './host/config.ts'
import { createCreativeFileDownloader } from './host/download.ts'
import { createCreativeLifecycle } from './host/lifecycle.ts'
import { resolveStateDir } from './host/partition.ts'
import { createCreativeRouteHandler, createCreativeFileRouteHandler, FILE_ROUTE_PATH, ROUTE_PATH, type CreativeFileRouteRequest, type CreativeFileRouteResponse } from './host/route.ts'
import { createCreativeAccessService, type CreativeAccessService } from './identity.ts'

/** Cordis function-plugin name. */
export const name = 'yootun-creative-workbench'

/** Host services required before the access service and the routes assemble. */
export const inject = ['webServer', 'yootunWorkbench']

/**
 * The connector face consumed by this plugin: strict access calls plus
 * invalidation subscriptions. Invalidation listeners receive the connector's
 * invalidation reason (`credential` / `transport` / `dispose`) unchanged. The
 * same face is the media connector consumed by the create/query chain
 * (caller `creative-workbench` 只放行 image/media 两域，域门在连接器内部).
 */
export type CreativeWorkbenchFace = AccessFace & { onInvalidate(listener: (reason: ConnectorInvalidationReason) => void): () => void }

/** Host context consumed by this plugin's `apply`. */
export interface CreativeHostContext {
  /** 同源 webServer（两个 exact 路由的登记与 origin 读取）。 */
  webServer: {
    /** The exact origin the webServer bound（kit 同源信任判定消费）. */
    getOrigin(): string
    /**
     * Register one exact-path route; returns the disposer removing it. The
     * handler face is the binary route's response surface（action 路由只用其
     * JSON 子集，结构兼容）。
     */
    register(input: {
      kind: 'exact'
      path: string
      handler: (req: CreativeFileRouteRequest, res: CreativeFileRouteResponse) => Promise<void>
    }): () => void
  }
  yootunWorkbench: CreativeWorkbenchFace
  /** 有限日志面（卸载预算耗尽等安全诊断；不带提示词、路径与凭证）。 */
  logger: { warn(message: string): void }
  provide(name: 'yootunCreativeAccess', value: CreativeAccessService): void
  /** Register one effect; the disposer runs in reverse registration order on unload. */
  effect(fn: () => Effect, name?: string): unknown
}

/** 列表缩略图最长边像素与 JPEG 质量由部署配置解析（config.gallery 唯一事实来源）。 */

/**
 * Assemble the Host entry: resolve the deployment config, provide the strict
 * access-generation service, assemble the employee-generation lifecycle with
 * the real codecs and downloader, and register both same-origin routes.
 * @param ctx - the host plugin context.
 * @param config - loader-provided raw config（`resolveCreativeConfig` 唯一解析
 *   入口；未配置或空对象解析为全默认）。
 */
export function apply(ctx: CreativeHostContext, config?: unknown): void {
  const resolved: CreativeConfig = resolveCreativeConfig(config)

  const service = createCreativeAccessService({
    resolve: (signal) => resolveCreativeEmployee(ctx.yootunWorkbench, signal),
    onConnectorInvalidate: (listener) => ctx.yootunWorkbench.onInvalidate(listener),
  })
  ctx.provide('yootunCreativeAccess', service)

  const codecs = createCreativeImageCodecs({
    maxDecodedPixels: resolved.references.maxDecodedPixels,
    thumbMaxEdge: resolved.gallery.thumbMaxEdge,
    thumbJpegQuality: resolved.gallery.thumbJpegQuality,
    referenceTargetBytes: resolved.references.compressTargetBytes,
    referenceMaxAdmissionBytes: resolved.references.maxBytesPerImage,
    referenceMaxEdge: resolved.references.maxEdgePixels,
    referenceSourcePixelCeiling: REFERENCE_SOURCE_PIXEL_CEILING,
  })
  const lifecycle = createCreativeLifecycle({
    access: service,
    // 空串走 partition 缺省链（env 覆盖或 ~/.dofe/...）；显式值原样透传。
    stateDir: resolved.stateDir === '' ? resolveStateDir(process.env) : resolved.stateDir,
    connector: ctx.yootunWorkbench,
    maxParallelFetches: resolved.downloads.maxParallelFetches,
    requestBudget: resolved.requests.budget,
    fileBudget: {
      maxDownloadBytes: resolved.downloads.maxDownloadBytes,
      maxDecodedPixels: resolved.downloads.maxDecodedPixels,
    },
    // openai 通道产物域：未配置（null）即 openai 通道整体关闭——GPT 新建被付费
    // 前置拒绝、bootstrap 不暴露 GPT，openai 产物下载 fail-closed。
    openaiDownloadHost: resolved.downloads.openaiHost,
    // 部署未批准任何下载来源时产物下载器 fail-closed：每次下载按稳定错误失败，
    // 绝不因配置了其他下载参数或省略批准域而放行任意来源。
    downloader: resolved.downloads.downloadsEnabled
      ? createCreativeFileDownloader({
        approvedHosts: resolved.downloads.approvedHosts,
        connectTimeoutMs: resolved.downloads.connectTimeoutMs,
        readTimeoutMs: resolved.downloads.readTimeoutMs,
        maxRedirectHops: resolved.downloads.maxRedirectHops,
      })
      : createFailClosedDownloader(),
    decoder: codecs.decoder,
    thumbEncoder: codecs.thumbEncoder,
    gallery: {
      pageSize: resolved.gallery.pageSize,
      closeTimeoutMs: resolved.gallery.closeTimeoutMs,
    },
    tracker: {
      baseDelayMs: resolved.polling.baseDelayMs,
      maxDelayMs: resolved.polling.maxDelayMs,
      maxBackoffAttempts: resolved.polling.maxBackoffAttempts,
      jitterRatio: resolved.polling.jitterRatio,
    },
  })
  const tasks: TaskRegistry = createTaskRegistry()
  const assembly = createCreativeRouteAssembly({
    access: service,
    lifecycle,
    referenceDecoder: codecs.referenceDecoder,
    referenceNormalizer: codecs.referenceNormalizer,
    config: resolved,
    connector: ctx.yootunWorkbench,
  })

  // 卸载（实施单 §3.5）：effect 按 LIFO 先撤销两个同源路由（关入口），再执行
  // 本收尾——令代次无效（同步作废在途解析与已签发票据、经失效通知取消在途创
  // 建与跟踪/保存）、按预算有界排空在途 HTTP 分发，最后等待图库收尾落定（租约
  // 关闭、根队列排空、单写者锁释放）。两段等待共用同一个 disposeBudgetMs（收
  // 尾段只等剩余预算）：排空耗尽或生命周期收尾卡住（如被占用的句柄）都写安
  // 全诊断（不含提示词、路径与凭证）后照常结束卸载，收尾在后台继续落定（其
  // rejection 已被消费，不产生 unhandled rejection）；卸载总时长因此以
  // disposeBudgetMs 统一封顶，不留无限计时器。
  ctx.effect(() => async () => {
    service.dispose()
    const startedAt = Date.now()
    const outcome = await tasks.awaitSettled(resolved.disposeBudgetMs)
    if (outcome.exhausted) {
      ctx.logger.warn(`yootun-creative-workbench: ${String(outcome.pending)} request(s) still unsettled after the ${String(resolved.disposeBudgetMs)}ms dispose budget`)
    }
    const teardownBudgetMs = Math.max(0, resolved.disposeBudgetMs - (Date.now() - startedAt))
    let teardownTimer: ReturnType<typeof setTimeout> | undefined
    try {
      const settled = await Promise.race([
        lifecycle.dispose().then(() => true, () => true),
        new Promise<false>((resolve) => { teardownTimer = setTimeout(() => resolve(false), teardownBudgetMs) }),
      ])
      if (!settled) {
        ctx.logger.warn(`yootun-creative-workbench: lifecycle teardown did not settle within the remaining ${String(teardownBudgetMs)}ms of the dispose budget; teardown continues detached`)
      }
    } finally {
      if (teardownTimer !== undefined) clearTimeout(teardownTimer)
    }
  }, 'yootun-creative-workbench: bounded drain')

  // 两个同源 exact 路由：action 路由与受控二进制路由；在途分发登记进任务登记
  // 表，dispose 的有界排空据此覆盖仍在运行的请求。第二个登记失败时撤销已登
  // 记的第一个再上抛，绝不留下半装配的路由对。
  ctx.effect(() => {
    const origin = (): string => ctx.webServer.getOrigin()
    const actionHandler = createCreativeRouteHandler(origin, assembly.actionDeps)
    const fileHandler = createCreativeFileRouteHandler(origin, assembly.fileDeps)
    const revokeAction = ctx.webServer.register({
      kind: 'exact',
      path: ROUTE_PATH,
      handler: (req, res) => tasks.runTracked(() => actionHandler(req, res)),
    })
    let revokeFile: () => void
    try {
      revokeFile = ctx.webServer.register({
        kind: 'exact',
        path: FILE_ROUTE_PATH,
        handler: (req, res) => tasks.runTracked(() => fileHandler(req, res)),
      })
    } catch (error: unknown) {
      revokeAction()
      throw error
    }
    return () => {
      revokeFile()
      revokeAction()
    }
  }, 'yootun-creative-workbench: same-origin routes')
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** 创作台授权代次服务（本插件 Host 半 provide；敏感动作开工领票、按代次复核）。 */
    yootunCreativeAccess: CreativeAccessService
  }
}

export {
  createCreativeAccessService,
  RETRY_DELAYS_MS,
  type CreativeAccessDeps,
  type CreativeAccessObservable,
  type CreativeAccessOptions,
  type CreativeAccessPhase,
  type CreativeAccessService,
  type CreativeAccessState,
  type CreativeAccessTicket,
} from './identity.ts'
export { resolveCreativeConfig, type CreativeConfig } from './host/config.ts'
export { createCreativeRouteAssembly, createFailClosedDownloader, type CreativeRouteAssembly, type CreativeRouteAssemblyInput } from './host/assembly.ts'
export { createCreativeLifecycle, type CreativeLifecycle, type CreativeEmployeeSession } from './host/lifecycle.ts'
export { FILE_ROUTE_PATH, ROUTE_PATH } from './host/route.ts'
export { PANEL_ID, PANEL_ORDER, WORKBENCH_ID, NS } from './constants.ts'
