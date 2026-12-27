/**
 * 创作台同源 action 业务层（实施单 §2.7/§3.5/§3.6）：{@linkcode
 * createCreativeHandlers} 按员工代次绑定一组依赖（绑定票据、授权服务、本机
 * 图库、创建链、单飞跟踪、参考图解码器、参考与请求预算、部署开关），实现
 * {@linkcode CreativeRouteHandlers} 全部十个 action 的真实业务裁决。授权绑定
 * （实施单 §3.4.7）：每个敏感动作开工前复核绑定票据，异步等待之后、副作用与
 * 交付之前再次复核——票据失效一律以稳定 `CREATIVE_ACCESS_UNAVAILABLE` 结束
 * （detail 区分明确无权与不可判定），旧员工的操作结果绝不交付给新代次；已开
 * 工的操作照常完成，只对旧连接隐瞒结果。参考图的图库引用在本模块内经真实读
 * 取租约读原图并在 finally 可靠关闭（归属与删除标记校验在租约内完成）。受理
 * 结果以 run 投影交付：业务阶段在 `run.phase` 与 `slot.remote`/`slot.save`
 * （远端七态与本地保存七态独立、互不回退），确定拒绝与结果不明的稳定码落在
 * 槽位 `errorCode`；Host 错误 `reason` 只用插件白名单码，绝不与 Tools 业务码
 * 互认。受理编号未持久化时 handler 先经创建链补写一次（只重试写 ID，绝不重
 * 发创建）再投影。投影最小披露：不下发意图摘要、客户端意图 ID、参考内容、
 * 磁盘路径、签名 URL、临时产物 URL、sha256 与员工身份；近史摘要给安全截断标
 * 题与首个已保存槽封面，完整提示词只在本机 run 详情出现（员工本人数据）。
 * 输入校验失败（提示词、模型目录、规格组合、参考内容）在登记前拒绝——零登记
 * 零调用。本模块无自身可变状态、不持定时器、不排队；依赖实例的生命周期归装
 * 配层。
 * @module
 */
import {
  CREATIVE_IMAGE_MODELS,
  CreativeInputError,
  DEFAULT_MODEL_ID,
  PROMPT_MAX_CODEPOINTS,
  RATIOS,
  RATIO_PIXELS,
  normalizePrompt,
  resolveImageSpec,
  transparentReferenceRequiresAlpha,
  type CreativeRequestBudget,
  type ImageBackground,
  type ImageOptimizeMode,
  type ImageOutputFormat,
  type ImageResolution,
  type ResolvedImageSpec,
} from './catalog.ts'
import { CreativeStoreError } from './errors.ts'
import { CreativeGalleryError, DEFAULT_GALLERY_PAGE_SIZE, titleFromPrompt, type CreativeGallery } from './gallery.ts'
import { intentIdFromRunId, isRunId, type RunId } from './ids.ts'
import { lookupImageTask, type CreativeMediaConnector, type ImageTaskLookupOutcome } from './media.ts'
import {
  REFERENCES_MAX,
  SLOTS_PER_RUN_MAX,
  type GalleryAsset,
  type GalleryIndex,
  type GalleryRun,
  type RemoteSlotStatus,
  type RunPhase,
  type RunSettings,
  type RunSlot,
  type SaveStatus,
} from './model.ts'
import {
  parseReferenceInputs,
  resolveReferences,
  type CreativeImageDecoder,
  type CreativeReferenceInput,
  type CreativeReferenceLimits,
  type CreativeReferenceNormalizer,
  type CreativeReferenceSource,
  type ResolvedReferences,
} from './references.ts'
import { isStableCode } from './protocol.ts'
import { CreativeSubmissionError, type CreativeRunService, type SubmitIntentOutcome } from './runs.ts'
import { createCreativeTracker } from './tracker.ts'
import type {
  AssetActionArgs,
  CreateActionArgs,
  CreativeHandlerPayload,
  CreativeRouteHandlers,
  CreativeRouteSuccess,
  DeleteAssetActionArgs,
  GalleryActionArgs,
  RecentActionArgs,
  ImageTaskLookupActionArgs,
  RemoveRunActionArgs,
  ResumeQueryActionArgs,
  RetrySaveActionArgs,
  RunActionArgs,
  SetFavoriteActionArgs,
} from './protocol.ts'
import type { CreativeAccessService, CreativeAccessTicket } from '../identity.ts'

// ---------------------------------------------------------------------------
// 投影视图（实施单 §2.7 的响应数据面；全部键显式，最小披露）。
// ---------------------------------------------------------------------------

/** bootstrap 的一个可显示模型档案（表单约束面；档案内部像素边界不下发）。 */
export interface CreativeModelOptionView {
  readonly modelId: string
  readonly displayName: string
  /** 通道分支（请求与查询投影判别键；客户端据此按模型约束参考与张数）。 */
  readonly channel: 'ark' | 'openai'
  readonly sizeTiers: readonly ImageResolution[]
  readonly outputFormats: readonly ImageOutputFormat[]
  readonly defaultOutputFormat: ImageOutputFormat
  readonly backgrounds: readonly ImageBackground[]
  readonly defaultBackground: ImageBackground
  /** 透明背景要求的参考图张数；`null` 表示无额外约束（UI 据此提示）。 */
  readonly transparentBackgroundReferenceImages: number | null
  readonly optimizeModes: readonly ImageOptimizeMode[]
  readonly defaultOptimizeMode: ImageOptimizeMode
  /** 模型级参考图上限（GPT 10、Ark 10；1221 放宽至 5，2026-12-27 契约 1.0 放宽至 10）。 */
  readonly maxReferences: number
  /** 模型级单次受理张数上限（GPT 1、Ark 4；再受部署批量开关约束）。 */
  readonly maxCount: number
}

/** bootstrap 的默认表单值与比例枚举（比例表是公开的拟用像素基线）。 */
export interface CreativeBootstrapDefaults {
  readonly modelId: string
  /** 自动比例（`request.size` 直接用档位）。 */
  readonly ratio: null
  readonly resolution: ImageResolution
  readonly count: 1
  readonly ratios: readonly typeof RATIOS[number][]
  readonly ratioPixels: typeof RATIO_PIXELS
}

/** bootstrap 的预算投影（前端预校验用；无凭证与部署内部值）。 */
export interface CreativeBootstrapLimits {
  /** 本部署是否允许付费创建（关闭时前端禁用创建入口）。 */
  readonly creationEnabled: boolean
  /** 单次受理的槽位数上限：批量开启才 4，否则 1。 */
  readonly maxCount: 1 | typeof SLOTS_PER_RUN_MAX
  readonly maxReferences: typeof REFERENCES_MAX
  readonly promptMaxCodepoints: typeof PROMPT_MAX_CODEPOINTS
  readonly maxBytesPerImage: number
  readonly maxDecodedPixels: number
  /** 完整 MCP 创建请求的 UTF-8 字节上限（含包络开销）。 */
  readonly maxRequestBytes: number
}

/** 近史摘要的封面：首个已保存槽的作品元数据（无已保存槽为 `null`）。 */
export interface CreativeCoverView {
  readonly assetId: GalleryAsset['assetId']
  readonly mime: GalleryAsset['mime']
  readonly width: number
  readonly height: number
}

/** 一条近期批次摘要（一批一行；标题安全截断，完整提示词不进摘要）。 */
export interface CreativeRunSummaryView {
  readonly runId: GalleryRun['runId']
  readonly createdAt: string
  readonly updatedAt: string
  readonly phase: RunPhase
  readonly requestedCount: number
  readonly title: string
  readonly images: readonly Omit<CreativeRunSlotView, 'errorCode'>[]
  readonly cover: CreativeCoverView | null
}

/** 一个槽位的投影：远端七态与本地保存七态独立，错误码稳定。 */
export interface CreativeRunSlotView {
  readonly index: number
  readonly remote: RemoteSlotStatus
  readonly save: SaveStatus
  readonly assetId: GalleryAsset['assetId'] | null
  readonly errorCode: string | null
}

/** 一次受理的完整本机投影（run 详情；完整提示词仅员工本人可见）。 */
export interface CreativeRunView {
  readonly runId: GalleryRun['runId']
  readonly kind: GalleryRun['kind']
  readonly createdAt: string
  readonly updatedAt: string
  readonly phase: RunPhase
  readonly requestedCount: number
  readonly prompt: string
  readonly settings: RunSettings
  readonly referenceCount: number
  /** 已验证受理的远端 ID；未受理或结果不明为 `null`（供人工核实展示）。 */
  readonly remoteId: GalleryRun['remoteId']
  readonly slots: readonly CreativeRunSlotView[]
  readonly revision: number
}

/** {@linkcode createCreativeHandlers} 的依赖组（按员工代次绑定的实例集合）。 */
export interface CreativeHandlersDeps {
  /**
   * 本组 handlers 绑定的授权票据：开工前与每次异步等待之后复核它（绝不重取
   * 当前授权），失效即整组以 `CREATIVE_ACCESS_UNAVAILABLE` 拒绝。与 route 层
   * 的按票选取工厂（`CreativeHandlerSelection`）同口径——装配为每次开工签发
   * 的原票构造本组依赖；代次变化即旧票失效、旧组自然废弃。
   */
  readonly ticket: CreativeAccessTicket
  /** 授权服务（不可用时的稳定 detail 来源；生产为插件 provide 的实例）。 */
  readonly access: CreativeAccessService
  /** 当前员工的本机图库（列表、详情、收藏、删除与读取租约的唯一入口）。 */
  readonly gallery: CreativeGallery
  /** 创建链服务（意图登记、一次创建、受理投影与编号补写）。 */
  readonly runs: CreativeRunService
  /** 单飞跟踪（恢复只读查询与显式保存重试）。 */
  readonly tracker: ReturnType<typeof createCreativeTracker>
  /** 连接器最小 face（`imageTaskLookup` 的只读核实工具调用经它发出）。 */
  readonly connector: CreativeMediaConnector
  /** 参考图解码器（必需注入；本模块不实现解码）。 */
  readonly decoder: CreativeImageDecoder
  /** 参考图安全预处理（必需注入；图库原件等比缩小压缩到提交目标，原件不改）。 */
  readonly normalizer: CreativeReferenceNormalizer
  /** 参考图预算（提交字节、原文件字节与解码像素上限；来自插件 Config）。 */
  readonly limits: CreativeReferenceLimits
  /** 创建请求的字节预算（bootstrap 投影与创建链共用；来自插件 Config）。 */
  readonly budget: CreativeRequestBudget
  /**
   * 部署事实：本部署是否允许付费创建（前端据此禁用创建入口）。缺席按部署
   * 安全默认 `false`。本模块只把它投影进 bootstrap；创建的部署面拒绝在路由
   * 装配的付费前置检查，不在此重复实现。
   */
  readonly creationEnabled?: boolean
  /**
   * 部署事实：本部署是否允许多张批量受理。缺席按部署安全默认 `false`；
   * bootstrap 的 `maxCount` 据此投影：开才 {@linkcode SLOTS_PER_RUN_MAX}，
   * 否则 1。
   */
  readonly batchEnabled?: boolean
  /**
   * 部署事实：本部署是否开放 openai 通道（`downloads.openaiHost` 已配置）。
   * 缺席按部署安全默认 `false`：bootstrap 不暴露 GPT 档案；openai 创建的
   * 运行时拦截在路由装配的付费前置检查，不在此重复实现。
   */
  readonly openaiEnabled?: boolean
}

// ---------------------------------------------------------------------------
// 投影派生（无副作用纯函数；模块级常量只读派生自 catalog）。
// ---------------------------------------------------------------------------

/** bootstrap 近史摘要条数（工作台近史一屏的固定展示值）。 */
const BOOTSTRAP_RECENT_MAX = 5

/** bootstrap 的可显示模型投影（只读派生；档案内部像素边界不下发）。 */
const MODEL_OPTION_VIEWS: readonly CreativeModelOptionView[] = CREATIVE_IMAGE_MODELS.map((entry) => ({
  modelId: entry.modelId,
  displayName: entry.displayName,
  channel: entry.channel,
  sizeTiers: entry.sizeTiers,
  outputFormats: entry.outputFormats,
  defaultOutputFormat: entry.defaultOutputFormat,
  backgrounds: entry.backgrounds,
  defaultBackground: entry.defaultBackground,
  transparentBackgroundReferenceImages: entry.transparentBackgroundReferenceImages,
  optimizeModes: entry.optimizeModes,
  defaultOptimizeMode: entry.defaultOptimizeMode,
  maxReferences: entry.maxReferences,
  maxCount: entry.maxCount,
}))

/** bootstrap 的默认表单值（协议基线：自动比例、1K、1 张）。 */
const BOOTSTRAP_DEFAULTS: CreativeBootstrapDefaults = {
  modelId: DEFAULT_MODEL_ID,
  ratio: null,
  resolution: '1K',
  count: 1,
  ratios: RATIOS,
  ratioPixels: RATIO_PIXELS,
}

/** 封面取首个未删且已保存的槽位（无已保存槽为 `null`，UI 显示状态）。 */
function coverOf(index: GalleryIndex, run: GalleryRun): CreativeCoverView | null {
  for (const slot of run.slots) {
    if (slot.save !== 'saved' || slot.assetId === null) continue
    const asset = index.assets.find((candidate) => candidate.runId === run.runId && candidate.index === slot.index)
    if (asset === undefined) continue
    return { assetId: asset.assetId, mime: asset.mime, width: asset.width, height: asset.height }
  }
  return null
}

function projectRunSummary(index: GalleryIndex, run: GalleryRun): CreativeRunSummaryView {
  return {
    runId: run.runId,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
    phase: run.phase,
    requestedCount: run.requestedCount,
    title: titleFromPrompt(run.prompt),
    images: run.slots.map(({ index, remote, save, assetId }) => ({ index, remote, save, assetId })),
    cover: coverOf(index, run),
  }
}

function projectSlot(slot: RunSlot): CreativeRunSlotView {
  return { index: slot.index, remote: slot.remote, save: slot.save, assetId: slot.assetId, errorCode: slot.errorCode }
}

function projectRun(run: GalleryRun): CreativeRunView {
  return {
    runId: run.runId,
    kind: run.kind,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
    phase: run.phase,
    requestedCount: run.requestedCount,
    prompt: run.prompt,
    settings: run.settings,
    referenceCount: run.referenceCount,
    remoteId: run.remoteId,
    slots: run.slots.map(projectSlot),
    revision: run.revision,
  }
}

/** 受理时间倒序（同刻按 runId 决胜的全序；不改动原数组）。已移除（hidden）
 * 的空记录不进可见列表：凭据保留供幂等重放，但不再出现在最近生成。 */
function sortRunsNewestFirst(runs: readonly GalleryRun[]): readonly GalleryRun[] {
  return [...runs]
    .filter((run) => run.hidden !== true)
    .sort((a, b) => {
      const delta = Date.parse(b.createdAt) - Date.parse(a.createdAt)
      if (delta !== 0) return delta
      return a.runId < b.runId ? 1 : a.runId > b.runId ? -1 : 0
    })
}

// ---------------------------------------------------------------------------
// recent 的 keyset 游标（排序元组 `{createdAt,runId}`；损坏明确拒绝）。
// ---------------------------------------------------------------------------

interface RecentCursorPayload {
  readonly v: 1
  readonly before: {
    readonly createdAt: string
    readonly runId: string
  }
}

/** `run` 是否比游标更旧（落入下一页）。 */
function runOlderThan(run: GalleryRun, before: RecentCursorPayload['before']): boolean {
  const runTime = Date.parse(run.createdAt)
  const beforeTime = Date.parse(before.createdAt)
  if (runTime !== beforeTime) return runTime < beforeTime
  return run.runId < before.runId
}

function encodeRecentCursor(before: RecentCursorPayload['before']): string {
  const payload: RecentCursorPayload = { v: 1, before }
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
}

function decodeRecentCursor(raw: string): RecentCursorPayload['before'] {
  let payload: unknown
  try {
    payload = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'))
  } catch (_unreadable: unknown) {
    throw new CreativeGalleryError('CREATIVE_GALLERY_INVALID', 'recent cursor is malformed')
  }
  if (typeof payload !== 'object' || payload === null) {
    throw new CreativeGalleryError('CREATIVE_GALLERY_INVALID', 'recent cursor is malformed')
  }
  const record = payload as Record<string, unknown>
  const before = record['before']
  if (record['v'] !== 1 || typeof before !== 'object' || before === null) {
    throw new CreativeGalleryError('CREATIVE_GALLERY_INVALID', 'recent cursor is malformed')
  }
  const beforeRecord = before as Record<string, unknown>
  const createdAt = beforeRecord['createdAt']
  const runId = beforeRecord['runId']
  if (typeof createdAt !== 'string' || !Number.isFinite(Date.parse(createdAt)) || typeof runId !== 'string' || !isRunId(runId)) {
    throw new CreativeGalleryError('CREATIVE_GALLERY_INVALID', 'recent cursor sort key is malformed')
  }
  return { createdAt, runId }
}

function narrowRecentLimit(raw: number | null | undefined): number {
  if (raw === undefined || raw === null) return DEFAULT_GALLERY_PAGE_SIZE.defaultPageSize
  if (!Number.isInteger(raw) || raw < 1 || raw > DEFAULT_GALLERY_PAGE_SIZE.maxPageSize) {
    throw new CreativeGalleryError('CREATIVE_GALLERY_INVALID', 'recent limit is outside the configured page range', { limit: DEFAULT_GALLERY_PAGE_SIZE.maxPageSize })
  }
  return raw
}

/**
 * Assemble the ten real business handlers bound to one employee generation.
 * @param deps - the per-generation instances (ticket, access, gallery, run
 *   service, tracker, decoder and budgets) plus the deployment creation and
 *   batch flags; absent flags mean the deployment-safe default (both off).
 * @returns the handlers for the same-origin action route.
 */
export function createCreativeHandlers(deps: CreativeHandlersDeps): CreativeRouteHandlers {
  // 部署开关的显式解析：缺席即部署安全默认（全关），只喂 bootstrap 投影。
  const creationEnabled = deps.creationEnabled ?? false
  const batchEnabled = deps.batchEnabled ?? false
  const openaiEnabled = deps.openaiEnabled ?? false
  const OK: CreativeRouteSuccess = 'ok'

  function okPayload(extra: Record<string, unknown>): CreativeHandlerPayload {
    return { status: OK, ...extra }
  }

  /** 票据失效的统一投影：reason 固定白名单码，detail 按授权阶段区分语义。 */
  function accessUnavailablePayload(): CreativeHandlerPayload {
    const snapshot = deps.access.state.getSnapshot()
    const detail = snapshot.phase === 'unauthorized'
      ? 'creative access is revoked for this identity'
      : snapshot.phase === 'unavailable' && snapshot.reason !== null
        ? `creative access is undecidable (${snapshot.reason})`
        : 'creative access is not currently usable for this identity'
    return { status: 'error', reason: 'CREATIVE_ACCESS_UNAVAILABLE', detail }
  }

  function ticketLive(): boolean {
    return deps.ticket.isCurrent()
  }

  /** 一个错误是否带白名单稳定码；是则投影为业务 error payload，否则交 route 收敛。 */
  function stablePayloadOf(error: unknown): CreativeHandlerPayload | undefined {
    const code = (error as { code?: unknown }).code
    if (typeof code === 'string' && isStableCode(code)) {
      return { status: 'error', reason: code }
    }
    return undefined
  }

  /**
   * action 的统一错误收敛：输入校验（含逐项失败）、创建链拒绝与白名单稳定码
   * 错误（store/gallery/tracker 域）一律转成业务 error payload——Client 端统一
   * 从 `HostActionError.reason` 本地化；白名单外的意外异常原样抛出，由 route
   * 层收敛为 `CREATIVE_ROUTE_INVALID_REQUEST` 且不透传细节。
   */
  async function guarded(operation: () => Promise<CreativeHandlerPayload>): Promise<CreativeHandlerPayload> {
    try {
      return await operation()
    } catch (error: unknown) {
      if (error instanceof CreativeInputError) return inputErrorPayload(error)
      if (error instanceof CreativeSubmissionError) return { status: 'error', reason: error.code }
      const stable = stablePayloadOf(error)
      if (stable !== undefined) return stable
      throw error
    }
  }

  /** 输入校验失败的投影：稳定码之外按需携带逐项失败与触发上限。 */
  function inputErrorPayload(error: CreativeInputError): CreativeHandlerPayload {
    const details = error.details
    return {
      status: 'error',
      reason: error.code,
      ...(details.failures !== undefined ? { failures: details.failures } : {}),
      ...(details.limit !== undefined ? { limit: details.limit } : {}),
    }
  }

  // -----------------------------------------------------------------------
  // 参考图的图库读取源：真实读取租约，finally 可靠关闭（读失败路径同样关闭）。
  // -----------------------------------------------------------------------

  const referenceSource: CreativeReferenceSource = {
    async readOriginal(assetId) {
      const lease = await deps.gallery.openRead(assetId, 'original')
      try {
        const bytes = await lease.handle.readFile()
        return { bytes, mime: lease.mime }
      } finally {
        await lease.close()
      }
    },
  }

  // -----------------------------------------------------------------------
  // bootstrap：可显示模型、默认值、预算与本人近史摘要。
  // -----------------------------------------------------------------------

  async function bootstrap(): Promise<CreativeHandlerPayload> {
    if (!ticketLive()) return accessUnavailablePayload()
    const index = deps.gallery.store.readIndex()
    const recent = sortRunsNewestFirst(index.runs)
      .slice(0, BOOTSTRAP_RECENT_MAX)
      .map((run) => projectRunSummary(index, run))
    return okPayload({
      // openai 通道未开放（downloads.openaiHost 未配置）时不暴露 GPT 档案：
      // 表单不可选择，也就不会产生先付费后无法下载的意图。
      models: openaiEnabled ? MODEL_OPTION_VIEWS : MODEL_OPTION_VIEWS.filter((view) => view.channel !== 'openai'),
      defaults: BOOTSTRAP_DEFAULTS,
      limits: {
        creationEnabled,
        maxCount: batchEnabled ? SLOTS_PER_RUN_MAX : 1,
        maxReferences: REFERENCES_MAX,
        promptMaxCodepoints: PROMPT_MAX_CODEPOINTS,
        maxBytesPerImage: deps.limits.maxBytesPerImage,
        maxSourceBytesPerImage: deps.limits.maxSourceBytesPerImage,
        targetBytesPerImage: deps.limits.compressTargetBytes,
        maxEdgePixels: deps.limits.maxEdgePixels,
        maxDecodedPixels: deps.limits.maxDecodedPixels,
        maxRequestBytes: deps.budget.maxMcpRequestBytes,
      },
      recent,
      revision: index.revision,
    })
  }

  // -----------------------------------------------------------------------
  // create：输入校验 → 授权复核 → 恰一次受理 → run 投影。
  // -----------------------------------------------------------------------

  /**
   * 受理编号未持久化时的即时补写：只重试写 ID，绝不重发创建；补写不可用
   * （授权丢失或服务关闭）时编号留在创建链内存，投影登记时的 run。
   */
  async function persistAcceptanceQuietly(runId: RunId): Promise<GalleryRun> {
    let retried: SubmitIntentOutcome | null = null
    try {
      retried = await deps.runs.retryPersistRemoteId(runId)
    } catch (_persistUnavailable: unknown) {
      // 补写被拒（授权不可用或已关闭）：如实投影 submitting，等恢复后经重放补写。
    }
    if (retried !== null) return retried.run
    const run = deps.gallery.store.findRun(runId)
    if (run === null) {
      throw new CreativeStoreError('CREATIVE_STORE_RUN_NOT_FOUND', 'the accepted run vanished before projection', { runId })
    }
    return run
  }

  async function submitOutcomePayload(outcome: SubmitIntentOutcome): Promise<CreativeHandlerPayload> {
    // 受理返回后的交付复核：等待期间换人/撤权的旧受理（含 access-lost）不交付。
    if (!ticketLive()) return accessUnavailablePayload()
    if (outcome.kind === 'accepted-unpersisted') {
      const persisted = await persistAcceptanceQuietly(outcome.run.runId)
      return okPayload({ run: projectRun(persisted), replayed: false })
    }
    return okPayload({ run: projectRun(outcome.run), replayed: outcome.kind === 'replayed' })
  }

  /** create 的错误收敛：意图冲突带既有记录指认，其余同 {@linkcode guarded}。 */
  function createErrorPayload(error: unknown): CreativeHandlerPayload {
    if (error instanceof CreativeStoreError && error.code === 'CREATIVE_STORE_INTENT_CONFLICT') {
      return {
        status: 'error',
        reason: error.code,
        ...(error.details.existingRunId !== undefined ? { existingRunId: error.details.existingRunId } : {}),
      }
    }
    if (error instanceof CreativeInputError) return inputErrorPayload(error)
    if (error instanceof CreativeSubmissionError) return { status: 'error', reason: error.code }
    const stable = stablePayloadOf(error)
    if (stable !== undefined) return stable
    throw error
  }

  async function create(args: CreateActionArgs): Promise<CreativeHandlerPayload> {
    if (!ticketLive()) return accessUnavailablePayload()
    // 登记前的确定拒绝：校验失败零登记零调用，失败细节全量逐项说明。
    let prompt: string
    let inputs: readonly CreativeReferenceInput[]
    let spec: ResolvedImageSpec
    try {
      prompt = normalizePrompt(args.prompt)
      inputs = parseReferenceInputs(args.references)
      spec = resolveImageSpec({
        model: args.model,
        ratio: args.ratio,
        resolution: args.resolution,
        format: args.format,
        background: args.background,
        optimize: args.optimize,
      }, inputs.length)
    } catch (error: unknown) {
      return createErrorPayload(error)
    }
    // 模型级上限在参考解析之前裁决（不为会被拒绝的张数付出解码成本）：
    // 两通道参考上限均 10（契约 1.0）、GPT 仅单张输出；超出给
    // 逐项失败，绝不静默截断。
    if (inputs.length > spec.maxReferences) {
      return inputErrorPayload(new CreativeInputError('CREATIVE_INPUT_INVALID', `the selected model accepts at most ${spec.maxReferences} reference image(s)`, {
        failures: inputs.slice(spec.maxReferences).map((_, position) => ({ index: spec.maxReferences + position, reason: 'too_many_for_model' })),
      }))
    }
    if (args.count > spec.maxCount) {
      return inputErrorPayload(new CreativeInputError('CREATIVE_INPUT_INVALID', `the selected model accepts at most ${spec.maxCount} image(s) per request`))
    }
    let references: ResolvedReferences
    try {
      references = await resolveReferences(inputs, {
        decoder: deps.decoder,
        normalizer: deps.normalizer,
        source: referenceSource,
        limits: deps.limits,
        requireAlphaOnAll: transparentReferenceRequiresAlpha(spec),
      })
    } catch (error: unknown) {
      return createErrorPayload(error)
    }
    // 副作用（持久登记与一次创建）前复核票据：等待期间换人的旧输入绝不进入登记。
    if (!ticketLive()) return accessUnavailablePayload()
    try {
      const outcome = await deps.runs.submitIntent({ intentId: args.intentId, prompt, spec, references, count: args.count })
      return await submitOutcomePayload(outcome)
    } catch (error: unknown) {
      return createErrorPayload(error)
    }
  }

  // -----------------------------------------------------------------------
  // recent / run / resumeQuery / retrySave。
  // -----------------------------------------------------------------------

  async function recent(args: RecentActionArgs): Promise<CreativeHandlerPayload> {
    if (!ticketLive()) return accessUnavailablePayload()
    const pageSize = narrowRecentLimit(args.limit)
    const before = args.cursor === undefined || args.cursor === null ? null : decodeRecentCursor(args.cursor)
    const index = deps.gallery.store.readIndex()
    const sorted = sortRunsNewestFirst(index.runs)
    const remaining = before === null ? sorted : sorted.filter((run) => runOlderThan(run, before))
    const page = remaining.slice(0, pageSize)
    const last = page[pageSize - 1]
    return okPayload({
      runs: page.map((run) => projectRunSummary(index, run)),
      nextCursor: remaining.length > pageSize && last !== undefined
        ? encodeRecentCursor({ createdAt: last.createdAt, runId: last.runId })
        : null,
    })
  }

  async function run(args: RunActionArgs): Promise<CreativeHandlerPayload> {
    if (!ticketLive()) return accessUnavailablePayload()
    const found = deps.gallery.store.findRun(args.runId)
    if (found === null) return { status: 'error', reason: 'CREATIVE_STORE_RUN_NOT_FOUND' }
    return okPayload({ run: projectRun(found) })
  }

  /**
   * 只读恢复：仅对有远端 ID 的 run 启动/恢复单飞跟踪；无 ID 的未决意图如实
   * 投影、绝不假造查询。跟踪拒绝按授权与服务状态收敛。
   */
  async function resumeQuery(args: ResumeQueryActionArgs): Promise<CreativeHandlerPayload> {
    if (!ticketLive()) return accessUnavailablePayload()
    const registered = deps.gallery.store.findRun(args.runId)
    if (registered === null) return { status: 'error', reason: 'CREATIVE_STORE_RUN_NOT_FOUND' }
    if (registered.remoteId !== null) {
      const start = await deps.tracker.trackRun(args.runId)
      if (!ticketLive()) return accessUnavailablePayload()
      if (!start.started) {
        if (start.reason === 'access-unavailable' || start.reason === 'access-changed' || start.reason === 'disposed') {
          return accessUnavailablePayload()
        }
        // unknown-run（等待期间历史收敛）、no-remote-id、already-tracked 与
        // nothing-to-recover 都是只读恢复的正常结束，投影如实呈现。
      }
    }
    const updated = deps.gallery.store.findRun(args.runId)
    if (updated === null) return { status: 'error', reason: 'CREATIVE_STORE_RUN_NOT_FOUND' }
    return okPayload({ run: projectRun(updated) })
  }

  /** 投影前重读一个槽位；等待期间历史收敛按缺槽拒绝（不泄露已删形态之外的值）。 */
  function slotProjection(runId: RunId, index: number): CreativeRunSlotView {
    const found = deps.gallery.store.findRun(runId)
    const slot = found?.slots[index - 1]
    if (found === null || slot === undefined) {
      throw new CreativeStoreError('CREATIVE_STORE_SLOT_NOT_FOUND', 'the slot vanished before projection', { runId })
    }
    return projectSlot(slot)
  }

  /** 显式保存重试：只对成功且保存失败的槽取回同一产物；在途重复按当前槽收敛。 */
  async function retrySave(args: RetrySaveActionArgs): Promise<CreativeHandlerPayload> {
    if (!ticketLive()) return accessUnavailablePayload()
    const registered = deps.gallery.store.findRun(args.runId)
    if (registered === null) return { status: 'error', reason: 'CREATIVE_STORE_RUN_NOT_FOUND' }
    if (registered.slots[args.index - 1] === undefined) return { status: 'error', reason: 'CREATIVE_STORE_SLOT_NOT_FOUND' }
    const result = await deps.tracker.retrySave(args.runId, args.index)
    if (!ticketLive()) return accessUnavailablePayload()
    if (result.ok) return okPayload({ slot: slotProjection(args.runId, args.index) })
    switch (result.reason) {
      case 'unknown-run':
        return { status: 'error', reason: 'CREATIVE_STORE_RUN_NOT_FOUND' }
      case 'already-saving':
        // 同槽保存已在途：幂等收敛为当前槽位投影（进行态由 save 状态表达）。
        return okPayload({ slot: slotProjection(args.runId, args.index) })
      case 'slot-not-retryable':
        return { status: 'error', reason: 'CREATIVE_STORE_STATE_INVALID', detail: 'only a succeeded slot with a failed save can be retried' }
      case 'start-in-flight':
        return { status: 'error', reason: 'CREATIVE_STORE_STATE_INVALID', detail: 'a tracking start is in flight for this run; retry shortly' }
      case 'access-unavailable':
      case 'access-changed':
      case 'disposed':
        return accessUnavailablePayload()
    }
  }

  // -----------------------------------------------------------------------
  // gallery / asset / setFavorite / deleteAsset：真实图库门面直连。
  // -----------------------------------------------------------------------

  async function gallery(args: GalleryActionArgs): Promise<CreativeHandlerPayload> {
    if (!ticketLive()) return accessUnavailablePayload()
    const page = deps.gallery.list({
      ...(args.query === undefined ? {} : { query: args.query }),
      ...(args.favoriteOnly === undefined ? {} : { favoriteOnly: args.favoriteOnly }),
      ...(args.cursor === undefined ? {} : { cursor: args.cursor }),
      ...(args.limit === undefined ? {} : { limit: args.limit }),
    })
    return okPayload({ items: page.items, nextCursor: page.nextCursor })
  }

  async function asset(args: AssetActionArgs): Promise<CreativeHandlerPayload> {
    if (!ticketLive()) return accessUnavailablePayload()
    return okPayload({ asset: deps.gallery.assetDetail(args.assetId) })
  }

  /** 收藏目标值（非翻转）：gallery 内同项串行，等待期间换人不交付旧结果。 */
  async function setFavorite(args: SetFavoriteActionArgs): Promise<CreativeHandlerPayload> {
    if (!ticketLive()) return accessUnavailablePayload()
    const result = await deps.gallery.setFavorite(args.assetId, args.favorite)
    if (!ticketLive()) return accessUnavailablePayload()
    return okPayload({ assetId: result.assetId, favorite: result.favorite, revision: result.revision })
  }

  /** 删除（gallery 内删除完成后才返回）；等待期间换人不交付旧结果。 */
  async function deleteAsset(args: DeleteAssetActionArgs): Promise<CreativeHandlerPayload> {
    if (!ticketLive()) return accessUnavailablePayload()
    const result = await deps.gallery.deleteAsset(args.assetId, { confirm: args.confirm })
    if (!ticketLive()) return accessUnavailablePayload()
    return okPayload({ assetId: result.assetId, deleted: result.deleted, revision: result.revision })
  }

  /**
   * 本机移除一条不可核查的终态空 run（确认在客户端层发生，`confirm` 已在传输
   * 层确证）；等待期间换人不交付旧结果。run 存在但不满足移除条件时按稳定
   * `CREATIVE_STORE_STATE_INVALID` 拒绝——绝不把「未移除」伪装成成功。
   */
  async function removeRun(args: RemoveRunActionArgs): Promise<CreativeHandlerPayload> {
    if (!ticketLive()) return accessUnavailablePayload()
    const removed = await deps.gallery.store.removeRunIfDisposable(args.runId)
    if (!ticketLive()) return accessUnavailablePayload()
    if (!removed && deps.gallery.store.findRun(args.runId) !== null) {
      return {
        status: 'error',
        reason: 'CREATIVE_STORE_STATE_INVALID',
        detail: 'only a terminal blank run without a remote id, or whose every slot failed without works, can be removed locally',
      }
    }
    return okPayload({ runId: args.runId, removed: true })
  }

  /**
   * 只读核实一条 unknown run 是否已有既有受理（tools 的
   * `workbench_image_task_lookup`，幂等键取 `intentIdFromRunId` 还原的原意图
   * 键；参数只有 runId——没有按时间、提示词或手输任务 ID 猜配的入口）。命
   * 中且匹配当前 run（通道、kind、批次张数一致）才受控找回：写远端 ID 进
   * `tracking` 并恢复既有跟踪链路（下载 → 图库）；不匹配、不可确认或工具
   * 不可用一律保持 unknown、可再查，绝不重发或补投。目标不是可见 unknown
   * run（已移除、已跟踪或非 unknown）时按 `found:false` 返回，不泄露存在性。
   */
  async function imageTaskLookup(args: ImageTaskLookupActionArgs): Promise<CreativeHandlerPayload> {
    if (!ticketLive()) return accessUnavailablePayload()
    const run = deps.gallery.store.findRun(args.runId)
    if (run === null || run.hidden === true || run.phase !== 'submissionUnknown' || run.remoteId !== null) {
      return okPayload({ found: false })
    }
    const outcome: ImageTaskLookupOutcome = await lookupImageTask(deps.connector, intentIdFromRunId(args.runId))
    if (!ticketLive()) return accessUnavailablePayload()
    if (outcome.kind !== 'confirmed') return okPayload({ found: false })
    // 匹配校验（拒绝即 `found:false`，保留 unknown 可再查）：收据通道与 kind
    // 必须与 run 登记一致；批次收据的张数必须与 run 受理张数一致（单图收据
    // 不携带该键，视为 1）。
    const receiptCount = outcome.requestedCount ?? 1
    if (outcome.channel !== run.settings.channel || receiptCount !== run.requestedCount) {
      return okPayload({ found: false })
    }
    const recovered = await deps.gallery.store.recoverUnknownRun(args.runId, outcome.remoteId)
    if (!ticketLive()) return accessUnavailablePayload()
    if (recovered === null) return okPayload({ found: false })
    await deps.tracker.trackRun(args.runId)
    if (!ticketLive()) return accessUnavailablePayload()
    const updated = deps.gallery.store.findRun(args.runId)
    if (updated === null) return okPayload({ found: false })
    return okPayload({ found: true, run: projectRun(updated) })
  }

  return {
    bootstrap: () => guarded(bootstrap),
    create: (args) => guarded(() => create(args)),
    recent: (args) => guarded(() => recent(args)),
    run: (args) => guarded(() => run(args)),
    resumeQuery: (args) => guarded(() => resumeQuery(args)),
    retrySave: (args) => guarded(() => retrySave(args)),
    gallery: (args) => guarded(() => gallery(args)),
    asset: (args) => guarded(() => asset(args)),
    setFavorite: (args) => guarded(() => setFavorite(args)),
    deleteAsset: (args) => guarded(() => deleteAsset(args)),
    removeRun: (args) => guarded(() => removeRun(args)),
    imageTaskLookup: (args) => guarded(() => imageTaskLookup(args)),
  }
}
