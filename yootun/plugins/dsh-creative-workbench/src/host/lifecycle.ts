/**
 * 员工代次生命周期（实施单 §3.4.7、§3.5「重启/卸载」）：把严格授权代次、员工
 * 分区、本机图库、文件保存管线、单飞跟踪与创建链组装成按 `(员工, 授权代次)`
 * 划界的会话单元。{@linkcode CreativeLifecycle.openFor} 按调用方传入的明确
 * {@linkcode CreativeAccessTicket} 打开（或复用）该代次的实例——票据由调用方
 * 领取，本单元不代发解析、绝不跟随换人：打开过程中的每次 await 之后复核服务
 * 存活与原票 `isCurrent`，失效即收尾已开实例并返回 null；最终登记段无
 * await，失效通知无法插入，旧打开因此不可能覆盖已登记的新实例。同代次并发
 * 打开合并为同一实例（恢复只执行一次）；不同代次（换人或同员工重授权）的在
 * 途打开先出口、前一实例收尾落定后本打开才继续，单写者锁使重开同根绝不与旧
 * 收尾竞争。授权失效通知的同步段停新动作：在途创建与跟踪/保存立即取消，图
 * 库按注入预算有界收尾（等待租约、排空根队列、释放锁）并挂上释放链；迟到响
 * 应因票据失效被 tracker 与 runs 的护栏隔离，迟到写被 store 的队列内复核拒
 * 绝。实例启动按实施单 §3.5 的顺序恢复且与保存管线不并发：先续清持久化删
 * 除，再做文件侧恢复（staging 清理、孤儿隔离、缺件扫描）、在场原件核验提交
 * 与缺缩略图重建，把进程中断的无编号 submitting 意图标为结果不明（保留核实
 * 信息，绝不重发创建），全部文件侧恢复完成后才恢复符合条件的只读查询——有
 * 远端 ID 的 tracking/paused 与存在未保存成功槽的 settled；确定未受理的终态
 * 不查询，无编号意图不假造可查询任务。恢复读取绑定调用时刻票据；受理回调显
 * 式转发受理票据启动跟踪，跟踪与受理同员工同代次。全部代次实例、全部保存路
 * 径的产物抓取经生命周期级 FIFO 并发门，在途下载总数不超过解析后的
 * `maxParallelFetches`（实施单 §2.9；缺省单批槽位上限），排队期间取消、失
 * 效或卸载的等待者绝不开始底层下载，成功与失败都即时释放名额。全部状态在工厂闭包内（模
 * 块顶层无可变状态）；{@linkcode CreativeLifecycle.dispose} 同步停新动作并等
 * 待在途打开出口与全部图库收尾落定（锁释放），不留无限计时器。
 * @module
 */
import {
  createCreativeFilePipeline,
  CreativeFileError,
  type CreativeFileDownloader,
  type CreativeFilePipeline,
  type CreativeImageDecoder,
  type CreativeThumbEncoder,
} from './files.ts'
import type { CreativeRequestBudget } from './catalog.ts'
import { SLOTS_PER_RUN_MAX } from './model.ts'
import {
  CreativeGalleryError,
  openCreativeGallery,
  type CreativeGallery,
  type CreativeGalleryOptions,
  type GalleryPageSizeConfig,
} from './gallery.ts'
import type { CreativeMediaConnector } from './media.ts'
import { createCreativeRunService, type CreativeRunService } from './runs.ts'
import type { CreativeGalleryStore } from './store.ts'
import { createCreativeTracker, type CreativeTrackerOptions } from './tracker.ts'
import type { CreativeAccessService, CreativeAccessTicket } from '../identity.ts'

/**
 * 进程中断的无编号提交意图的稳定码：重启恢复把磁盘遗留的 submitting 标为
 * 结果不明时写入全部槽位；受理结果只能人工核实，绝不重发创建。
 */
export const CREATIVE_SUBMISSION_INTERRUPTED = 'CREATIVE_SUBMISSION_INTERRUPTED'

/** 单飞跟踪服务面（{@linkcode createCreativeTracker} 的返回：trackRun/retrySave/dispose）。 */
export type CreativeTrackerService = ReturnType<typeof createCreativeTracker>

/** 一个员工代次的可用实例面：票据、图库、创建链与跟踪供上层（route 装配层）使用。 */
export interface CreativeEmployeeSession {
  /** 打开该实例的明确票据（员工与授权代次）；上层敏感动作可据此复核。 */
  readonly ticket: CreativeAccessTicket
  /** 本代次的图库门面（列表、详情、收藏、删除、读取租约）。 */
  readonly gallery: CreativeGallery
  /** 本代次的创建链服务（意图去重、一次创建、受理投影与编号补写）。 */
  readonly runService: CreativeRunService
  /** 本代次的单飞跟踪服务（恢复读取与保存触发）。 */
  readonly tracker: CreativeTrackerService
}

/** 图库面的装配配置（页大小与关闭预算；敏感操作复核缝留给 route 层注入）。 */
export interface CreativeLifecycleGalleryConfig {
  /** 列表页大小；缺省用 gallery 的缺省配置（§2.7：默认 24、最大 60）。 */
  readonly pageSize?: GalleryPageSizeConfig
  /** 关闭时等待活跃读取租约的预算（毫秒）；缺省用 gallery 的缺省预算。 */
  readonly closeTimeoutMs?: number
  /** 带时区 ISO 时间戳来源（store 透传；缺省系统时钟）。 */
  readonly now?: () => string
}

/** 文件保存管线的预算（实施单 §2.9；来自插件 Config，装配期校验非正整数即拒绝）。 */
export interface CreativeLifecycleFileBudget {
  /** 单次下载字节上限（正整数）。 */
  readonly maxDownloadBytes: number
  /** 单次解码像素上限（正整数）。 */
  readonly maxDecodedPixels: number
  /** 毫秒时钟（有效期判定；缺省系统时钟）。 */
  readonly now?: () => number
}

/** 生命周期组装依赖：授权服务、数据根、连接器与三组预算加三个注入组件。 */
export interface CreativeLifecycleDeps {
  /** 严格授权代次服务（失效通知驱动同步停动作）。 */
  readonly access: CreativeAccessService
  /** 本机数据根（生产经 Config，测试经临时目录）。 */
  readonly stateDir: string
  /** Workbench 连接器最小 face（创建与查询都经它调用）。 */
  readonly connector: CreativeMediaConnector
  /** 创建请求的字节预算（插件 Config）。 */
  readonly requestBudget: CreativeRequestBudget
  /** 文件保存管线预算（插件 Config）。 */
  readonly fileBudget: CreativeLifecycleFileBudget
  /**
   * openai 通道产物的唯一批准下载主机（部署 `downloads.openaiHost`）；
   * `null`（或缺席）表示本部署未开放 openai 通道——openai run 的产物下载
   * fail-closed，GPT 新建由路由装配的付费前置检查拒绝。
   */
  readonly openaiDownloadHost?: string | null
  /** 产物下载组件（批准域、超时与重定向由实现负责）。 */
  readonly downloader: CreativeFileDownloader
  /** 图片解码组件（签名与完整可解码性核验）。 */
  readonly decoder: CreativeImageDecoder
  /** 缩略图编码组件（从已核验原件生成列表缩略图）。 */
  readonly thumbEncoder: CreativeThumbEncoder
  /** 图库面配置；缺省全部走 gallery 缺省值。 */
  readonly gallery?: CreativeLifecycleGalleryConfig
  /** 跟踪节奏与注入缝（时钟、调度器、抖动）；缺省走 tracker 缺省值。 */
  readonly tracker?: CreativeTrackerOptions
  /**
   * 同一生命周期跨批次在途产物抓取的总并发上限（实施单 §2.9；插件 Config 的
   * `downloads.maxParallelFetches` 由入口传入，本单元是其唯一消费点）。缺省用
   * 单批槽位上限 {@linkcode SLOTS_PER_RUN_MAX}（旧调用口径不变）；正整数，
   * 非法值装配期拒绝。
   */
  readonly maxParallelFetches?: number
}

/** 员工代次生命周期：按票据打开同代实例、失效同步停动作、有界关停。 */
export interface CreativeLifecycle {
  /**
   * 按明确票据取得该员工代次的实例；启动恢复完成后才返回（恢复与保存管线不
   * 并发）。同代次并发调用合并为同一实例；票据已失效、服务已关闭或打开期间
   * 失效返回 null（已开实例收尾让位，绝不登记）；打开失败（锁忙、坏索引、
   * 恢复 IO 失败）原样上抛，不留下半开实例。
   */
  openFor(ticket: CreativeAccessTicket): Promise<CreativeEmployeeSession | null>
  /**
   * 有界关停：同步停新动作（在途创建与跟踪/保存立即取消），等待在途打开出口
   * 与全部图库收尾（租约关闭、根队列排空、单写者锁释放）落定。幂等；并发调
   * 用共享同一次收尾。此后 {@linkcode openFor} 恒返回 null。
   */
  dispose(): Promise<void>
}

/** 一个已组装的员工代次实例（闭包内持有；失效/关闭即整体收尾）。 */
interface EmployeeGeneration {
  /** 判别键 `<employeeId>:<generation>`：同代合并、异代串行的依据。 */
  readonly key: string
  readonly ticket: CreativeAccessTicket
  readonly gallery: CreativeGallery
  readonly pipeline: CreativeFilePipeline
  readonly tracker: CreativeTrackerService
  readonly runService: CreativeRunService
  readonly session: CreativeEmployeeSession
}

/** 代次键：同一员工同一授权代次共享一个实例。 */
function generationKeyOf(ticket: CreativeAccessTicket): string {
  return `${ticket.employeeId}:${String(ticket.generation)}`
}

/**
 * 组装员工代次生命周期。
 * @param deps - 授权服务、数据根、连接器、预算与注入组件。
 * @returns the lifecycle; all mutable state lives in this closure.
 */
export function createCreativeLifecycle(deps: CreativeLifecycleDeps): CreativeLifecycle {
  const maxParallelFetches = deps.maxParallelFetches ?? SLOTS_PER_RUN_MAX
  if (!Number.isInteger(maxParallelFetches) || maxParallelFetches <= 0) {
    throw new Error('maxParallelFetches must be a positive integer')
  }
  let disposed = false
  /** 当前已登记实例；失效通知即收尾并置 null。 */
  let current: EmployeeGeneration | null = null
  /** 在途打开（含恢复）；同代合并、异代串行的等待对象。 */
  let opening: { readonly key: string; readonly promise: Promise<CreativeEmployeeSession | null> } | null = null
  /** 最近一次已开始的图库收尾（锁释放落定）；重开同根前必须等待。 */
  let release: Promise<void> = Promise.resolve()
  /** dispose 的共享收尾；null 表示尚未请求关闭。 */
  let closing: Promise<void> | null = null

  // ---------------------------------------------------------------------------
  // 生命周期级抓取并发门：`maxParallelFetches`（实施单 §2.9）的唯一消费点。
  // ---------------------------------------------------------------------------

  /** 一个排队等待抓取名额的调用；出队时按其取消信号与生命周期存活复核。 */
  interface FetchWaiter {
    resolve(): void
    reject(error: unknown): void
    readonly signal: AbortSignal
  }

  /**
   * 拒绝一个等待抓取：触发（取消、失效、卸载）都是宿主实例或生命周期收尾，
   * 统一按「因收尾无法开始」的稳定码投影（消息区分具体触发）；这些失败的
   * outcome 一律被 tracker 的票据/存活复核丢弃，绝不落盘。
   */
  function refusedError(message: string): CreativeFileError {
    return new CreativeFileError('CREATIVE_FILE_DISPOSED', message)
  }

  /** 当前在途的底层下载数（各代次实例的全部保存路径共享）。 */
  let activeFetches = 0
  /** FIFO 名额等待队列：先到先得，绝不后来者优先。 */
  const fetchQueue: FetchWaiter[] = []

  /** 名额释放后逐个放行队首；已取消或生命周期已关闭的等待者直接拒绝，不占名额。 */
  function pumpFetchQueue(): void {
    for (;;) {
      const waiter = fetchQueue.shift()
      if (waiter === undefined) return
      if (activeFetches >= maxParallelFetches) {
        fetchQueue.unshift(waiter)
        return
      }
      if (waiter.signal.aborted) {
        waiter.reject(refusedError('the queued fetch was cancelled before it could start'))
        continue
      }
      if (disposed) {
        waiter.reject(refusedError('the lifecycle was disposed before the queued fetch could start'))
        continue
      }
      activeFetches += 1
      waiter.resolve()
    }
  }

  /** 卸载同步段：拒绝全部排队等待者，不留悬挂的保存续程。 */
  function cancelQueuedFetches(): void {
    for (;;) {
      const waiter = fetchQueue.shift()
      if (waiter === undefined) return
      waiter.reject(refusedError('the lifecycle was disposed before the queued fetch could start'))
    }
  }

  /**
   * 底层下载器的唯一通道：同一生命周期内全部代次实例、全部保存路径（受理保
   * 存、恢复续存、失败重试）的下载共享一个 FIFO 名额池，在途抓取总数不超过
   * 解析后的 `maxParallelFetches`。入队与出队都复核取消信号与生命周期存活：
   * 排队期间取消、失效或卸载的等待者拿到名额也绝不开始底层下载，按稳定错误
   * 折叠为保存失败（迟到写再由 tracker 的票据复核隔离）；成功与失败都在
   * `finally` 释放名额。
   */
  const gatedDownloader: CreativeFileDownloader = {
    async download(request) {
      if (request.signal.aborted) {
        throw refusedError('the fetch was cancelled before it could start')
      }
      if (disposed) {
        throw refusedError('the lifecycle was disposed before this fetch could start')
      }
      if (activeFetches >= maxParallelFetches) {
        await new Promise<void>((resolve, reject) => { fetchQueue.push({ resolve, reject, signal: request.signal }) })
      } else {
        activeFetches += 1
      }
      try {
        return await deps.downloader.download(request)
      } finally {
        activeFetches -= 1
        pumpFetchQueue()
      }
    },
  }

  /**
   * 收尾一个代次实例：同步停创建、跟踪与保存管线（在途动作按各自取消信号隔
   * 离），图库按预算有界收尾并把「锁已释放」挂上释放链。收尾自身的失败不向
   * 调用方逃逸：锁未释放的可观察后果是下一次打开的 `CREATIVE_STORE_BUSY`。
   */
  function beginRelease(generation: EmployeeGeneration): void {
    generation.runService.dispose()
    generation.tracker.dispose()
    generation.pipeline.dispose()
    release = generation.gallery.dispose().then(() => undefined, () => undefined)
  }

  const unsubscribeInvalidate: () => void = deps.access.onInvalidate(() => {
    if (disposed) return
    const generation = current
    if (generation === null) return
    current = null
    // 失效同步段停新动作：在途创建与跟踪/保存立即取消，图库有界收尾释放锁。
    // 在途打开尚未登记，由其 await 后复核收尾，绝不覆盖新实例。
    beginRelease(generation)
  })

  /** 原票是否仍可继续本段续程：服务存活且票据仍是当前授权代次。 */
  const ticketHolds = (ticket: CreativeAccessTicket): boolean => !disposed && ticket.isCurrent()

  /**
   * 把进程中断的无编号提交意图标为结果不明（实施单 §3.5「响应丢失」）：保留
   * 核实信息，绝不重发创建；单件标记失败（含排队窗口内票据失效与已被推进）
   * 保持 submitting，下一次启动恢复重标，不阻断其余恢复。
   */
  async function markInterruptedSubmissions(store: CreativeGalleryStore, ticket: CreativeAccessTicket): Promise<void> {
    const submitting = store.readIndex().runs.filter((run) => run.phase === 'submitting')
    for (const run of submitting) {
      try {
        await store.updateRun(run.runId, (currentRun) => (
          // 排队窗口内票据失效或生命周期已卸载（dispose 同步停新动作的口径延
          // 伸到排队写）：保持原 run 不变，注定丢弃的实例不写恢复标记。
          !ticketHolds(ticket) || currentRun.phase !== 'submitting'
            ? currentRun
            : {
              ...currentRun,
              phase: 'submissionUnknown',
              slots: currentRun.slots.map((slot) => ({ ...slot, errorCode: CREATIVE_SUBMISSION_INTERRUPTED })),
            }
        ))
      } catch (_markFailed: unknown) {
        // 标记无法落盘（IO 或实例已关闭）：保持 submitting，由下一次启动恢复重标。
      }
    }
  }

  /**
   * 恢复符合条件的只读查询：有远端 ID 的 tracking/paused，与存在未保存成功槽
   * （none/fetching/failed）的 settled——后者覆盖「崩溃遗留 fetching 续跑」与
   * 「保存失败重取同一产物」。确定未受理的终态与无编号意图不查询；trackRun
   * 返回判别结果，防御性隔离保证后台失败不逃逸为 unhandled rejection。
   */
  function resumeReads(tracker: CreativeTrackerService, store: CreativeGalleryStore): void {
    for (const run of store.readIndex().runs) {
      if (run.remoteId === null) continue
      const resumable = run.phase === 'tracking' || run.phase === 'paused'
        || (run.phase === 'settled' && run.slots.some((slot) => (
          slot.remote === 'succeeded' && (slot.save === 'none' || slot.save === 'fetching' || slot.save === 'failed')
        )))
      if (!resumable) continue
      void tracker.trackRun(run.runId).catch(() => undefined)
    }
  }

  /**
   * 实例启动恢复（实施单 §3.5）：续删 → 文件侧恢复与缺件扫描 → 在场原件核验
   * 提交 → 缺缩略图重建 → 无编号 submitting 标结果不明 → 恢复读。全部文件侧
   * 恢复完成后才触发跟踪，保存管线因此不与恢复并发。每步 await 之后复核原票，
   * 返回 false 表示票据已失效（实例由调用方收尾）；文件侧失败原样上抛。
   */
  async function restore(gallery: CreativeGallery, pipeline: CreativeFilePipeline, tracker: CreativeTrackerService, ticket: CreativeAccessTicket): Promise<boolean> {
    await gallery.resumePendingDeletes()
    if (!ticketHolds(ticket)) return false
    await gallery.recover()
    if (!ticketHolds(ticket)) return false
    await pipeline.recoverFetchingSlots()
    if (!ticketHolds(ticket)) return false
    await gallery.repairThumbs()
    if (!ticketHolds(ticket)) return false
    await markInterruptedSubmissions(gallery.store, ticket)
    if (!ticketHolds(ticket)) return false
    resumeReads(tracker, gallery.store)
    return true
  }

  /**
   * 打开一个新代次实例；每个 await 之后复核原票，失效即收尾返回 null。
   * `previous` 是发起时刻的在途打开（可为异代；同步段已排除同代合并）：其出口
   * 与释放链落定后本打开才继续，绝不与在途打开竞争同一员工根的单写者锁。
   */
  async function openNew(ticket: CreativeAccessTicket, key: string, previous: Promise<CreativeEmployeeSession | null> | null): Promise<CreativeEmployeeSession | null> {
    if (previous !== null) {
      await previous.catch(() => undefined)
      // 防御复核：正常合并路径下同代调用早已并入本打开，此处不可达；保留以使
      // 出口后的登记判定不依赖该前提。
      const settled = current
      if (settled !== null && settled.key === key) return settled.session
    }
    // 重开同根必须等上一实例收尾（单写者锁）。
    await release
    if (!ticketHolds(ticket)) return null

    /** 惰性重建缝的组装句柄：repairThumbs 只在管线组装后经恢复序列可达。 */
    const assembled: { pipeline: CreativeFilePipeline | null } = { pipeline: null }
    const galleryConfig = deps.gallery
    const galleryOptions: CreativeGalleryOptions = {
      ...(galleryConfig?.now !== undefined ? { now: galleryConfig.now } : {}),
      ...(galleryConfig?.pageSize !== undefined ? { pageSize: galleryConfig.pageSize } : {}),
      ...(galleryConfig?.closeTimeoutMs !== undefined ? { closeTimeoutMs: galleryConfig.closeTimeoutMs } : {}),
      rebuildThumb: (assetId, ext) => {
        const pipeline = assembled.pipeline
        if (pipeline === null) {
          throw new CreativeGalleryError('CREATIVE_GALLERY_INVALID', 'thumbnail repair ran before the file pipeline assembled')
        }
        return pipeline.rebuildThumb(assetId, ext)
      },
    }
    const gallery = await openCreativeGallery(deps.stateDir, ticket.employeeId, galleryOptions)

    let pipeline: CreativeFilePipeline
    let tracker: CreativeTrackerService
    let runService: CreativeRunService
    try {
      pipeline = createCreativeFilePipeline(
        { store: gallery.store, downloader: gatedDownloader, decoder: deps.decoder, thumbEncoder: deps.thumbEncoder },
        {
          maxDownloadBytes: deps.fileBudget.maxDownloadBytes,
          maxDecodedPixels: deps.fileBudget.maxDecodedPixels,
          openaiDownloadHost: deps.openaiDownloadHost ?? null,
          ...(deps.fileBudget.now !== undefined ? { now: deps.fileBudget.now } : {}),
        },
      )
      assembled.pipeline = pipeline
      tracker = createCreativeTracker(
        { store: gallery.store, connector: deps.connector, access: deps.access, pipeline },
        deps.tracker,
      )
      runService = createCreativeRunService({
        store: gallery.store,
        connector: deps.connector,
        access: deps.access,
        budget: deps.requestBudget,
        onAccepted: (runId, acceptedTicket) => {
          // 受理回调显式转发受理票据：自动跟踪与受理同员工同代次，绝不跟随换人。
          void tracker.trackRun(runId, acceptedTicket).catch(() => undefined)
        },
      })
    } catch (error: unknown) {
      // 组装失败（预算非法等装配错误 fails loud）：不留半开实例，锁随收尾释放。
      await gallery.dispose().then(() => undefined, () => undefined)
      throw error
    }
    const generation: EmployeeGeneration = {
      key,
      ticket,
      gallery,
      pipeline,
      tracker,
      runService,
      session: { ticket, gallery, runService, tracker },
    }
    try {
      const restored = await restore(gallery, pipeline, tracker, ticket)
      if (!restored) {
        beginRelease(generation)
        return null
      }
    } catch (error: unknown) {
      // 恢复失败（文件 IO 等）：不留半开实例，错误原样上抛由调用方处置。
      beginRelease(generation)
      throw error
    }
    // 最终登记段无 await，失效通知无法插入：票据已失效即收尾让位（旧打开绝不
    // 覆盖已登记的新实例），否则登记为当前代次。
    if (!ticketHolds(ticket)) {
      beginRelease(generation)
      return null
    }
    current = generation
    return generation.session
  }

  return {
    async openFor(ticket): Promise<CreativeEmployeeSession | null> {
      if (disposed || !ticket.isCurrent()) return null
      const key = generationKeyOf(ticket)
      // 同代打开合并：同一代次的实例只组装一次，启动恢复只执行一次。
      const generation = current
      if (generation !== null && generation.key === key) return generation.session
      const pending = opening
      if (pending !== null && pending.key === key) return pending.promise
      // 同步发起并登记打开位：异代在途打开的出口等待在 openNew 内串行。若先
      // await 再登记，并发的两个调用都会让出控制权后重复发起、竞争同一根锁。
      const promise = openNew(ticket, key, pending === null ? null : pending.promise)
      opening = { key, promise }
      // 打开落定后让出打开位：仍归本调用的打开才清（后续打开已覆盖则不动）。
      void promise.catch(() => undefined).then(() => {
        if (opening !== null && opening.promise === promise) opening = null
      })
      return promise
    },

    dispose(): Promise<void> {
      if (closing === null) {
        closing = (async () => {
          disposed = true
          // 排队抓取立即拒绝：卸载后不开始新的底层下载，也不留悬挂的等待者。
          cancelQueuedFetches()
          unsubscribeInvalidate()
          const generation = current
          if (generation !== null) {
            current = null
            beginRelease(generation)
          }
          // 在途打开在下一复核点收尾（挂释放链）；先等其出口再等释放链落定。
          const pending = opening
          if (pending !== null) await pending.promise.catch(() => undefined)
          await release
        })()
      }
      return closing
    },
  }
}
