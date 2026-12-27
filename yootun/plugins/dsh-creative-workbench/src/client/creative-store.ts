/**
 * 创作台注册周期状态 store（实施单 §1.3.7、§3.7 流程层）：草稿、参考草稿、
 * 单意图提交与本机 run 短轮询活在插件注册周期（`whileAllowed` 注册回调内创建
 * 的实例），不随中央面板卸载重挂载丢失；面板只是 store 的订阅者。实例释放
 *（撤权 / 换员工注销再注册 / 插件卸载）即清空草稿、取消计时器并回收全部对象
 * URL——「切员工清空」由同一机制承载，不落浏览器持久存储。
 *
 * 职责分界——
 * - bootstrap 读取三态与近史；生成意图守卫、快照冻结与失败归一（§1.3.3）。
 * - 参考草稿（§1.4）：本地选择 / 拖放 / 粘贴 / 图库引用同一有序草稿；预算与
 *   去重逐项聚合，顺序由插入顺序冻结；行为与 `use-references.ts` 对应（该
 *   hook 的单元测试继续守护同一语义，本类是它在注册周期的宿主形态）。
 * - 轮询只读本机 `run` 投影，不新建远端轮询；查询失败保留原相位（§3.5）。
 * - 删除登记：删除完成后按作品 ID（含槽位键）登记，全部 run 快照落地前净
 *   化——迟到旧快照不能复活已删卡（U12），图库来源的删除同样联动其他批次
 *   的预览；批次被 Host 整体清理后展示层呈现空态。
 * - 保存重试：对 `saveFailed` 槽取回同一产物（§1.5，无新费用）——当前 run
 *   的槽位状态在本类内核对并合并结果；历史批次预览的槽位状态由页面投影核
 *   对，完成联动（刷新历史投影与近史）也归页面。
 * @module
 */
import { fetchCreativeFile, fetchCreativeRecent, lookupCreativeRun, removeCreativeRun, retryCreativeSave } from './api.ts'
import type { CreativeLookupRunResult } from './schema.ts'

/** 一次只读核实的结论（见 {@linkcode CreativeWorkbenchActions.lookupRun}）。 */
export type CreativeLookupOutcome = 'confirmed' | 'unconfirmed' | 'unavailable'
import {
  fetchCreativeRun,
  resumeCreativeQuery,
  failureOf,
  loadCreativeBootstrap,
  creativeInputOf,
  runIdFromIntentId,
  submitCreativeSnapshot,
  type CreativeFailure,
  type CreativeIntentSnapshot,
} from './flows.ts'
import { PreprocessError, prepareReferenceImage, type PreparedImage } from './image-preprocess.ts'
import {
  classifyFileOf,
  digestHexOf,
  mapBounded,
  preprocessLimitsOf,
  referenceArgsOf,
  rejectCodeOfPreprocess,
  type ReferenceAddResult,
  type ReferenceImagePreparer,
  type ReferenceItem,
  type ReferenceSource,
  type ReferenceThumbState,
} from './references.ts'
import {
  newCreativeIntentId,
  RATIOS,
  type CreativeAssetId,
  type CreativeBootstrap,
  type CreativeIntentId,
  type CreativeModelOption,
  type CreativeRatio,
  type CreativeReferenceArg,
  type CreativeRun,
  type CreativeRunId,
  type CreativeRunSlot,
  type CreativeRunSummary,
  type CreativeSlotCount,
  type ImageBackground,
  type ImageOptimizeMode,
  type ImageOutputFormat,
  type ImageResolution,
} from './schema.ts'

/** 挂载后首次 run 轮询前的等待（本机投影短轮询；Host 侧另有查询预算）。 */
const DEFAULT_POLL_INTERVAL_MS = 3_000

/** 参考批处理在途并发（1221 实施单）：大图解码像素约 96 MiB/张，两在途即可控。 */
const REF_PREPROCESS_CONCURRENCY = 2

/** 参考标签拍平文案的缺省格式（生产由接线方按 locale 注入覆盖）。 */
const DEFAULT_PROMPT_REF_LABEL = (index: number): string => `[图片${String(index)}]`

/**
 * 提示词草稿段（编辑事实源）：普通文本或参考图引用标签。标签只存参考项的
 * 稳定本地 `key`，绝不以数字、文件名或正则从普通文字反推引用；拍平投影
 * （{@linkcode CreativeDraft.prompt}）在提交与统计时才按当前参考草稿把标签
 * 转成『[图片N]』纯文本。类型是纯内存草稿形态，不进入任何请求或持久化。
 */
export type CreativePromptSegment =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'refTag'; readonly refKey: string }

/** 内存草稿（F 默认值在 bootstrap 就绪时初始化；`advancedOpen` 是纯 UI 态）。 */
export interface CreativeDraft {
  /** 拍平纯文本投影：标签按当前参考列表转为『[图片N]』，所引项失效时拍空串。
   * 提交快照、字数统计与覆盖确认判定都读它；编辑器内标签的显示文本不含方括号，
   * 与本投影不同。 */
  prompt: string
  /** 带标签的编辑事实源（{@linkcode CreativePromptSegment}）；`prompt` 是它
   * 的拍平投影，参考草稿重排 / 移除后随之重算。 */
  promptSegments: readonly CreativePromptSegment[]
  modelId: string
  /** `null` = 自动比例。 */
  ratio: CreativeRatio | null
  resolution: ImageResolution
  count: CreativeSlotCount
  format: ImageOutputFormat
  background: ImageBackground
  optimize: ImageOptimizeMode
  advancedOpen: boolean
}

/** bootstrap 读取三态。 */
export type CreativeBootstrapState =
  | { kind: 'loading' }
  | { kind: 'ready'; data: CreativeBootstrap }
  | { kind: 'failed'; failure: CreativeFailure }

/** 提交与跟踪状态：`verifying` 是创建响应丢失后的本机核查；`unverified` 是
 * 核查也未确认的结果未知态（禁新键重发）；`failed` 仅承载 Host 响应已明确
 * 到达的前置拒绝（可修正后重提）。受理前的三个相位都携带点击时冻结的意图
 * 快照（`pending` 起点冻结、核查路径透传）：本次生成态的呈现绑定本次提交而
 * 非可变草稿——延迟受理期间编辑表单不改变舞台显示。 */
export type CreativeSubmitState =
  | { kind: 'idle' }
  | { kind: 'pending'; snapshot: CreativeIntentSnapshot }
  | { kind: 'verifying'; intentId: CreativeIntentId; snapshot: CreativeIntentSnapshot }
  | { kind: 'unverified'; intentId: CreativeIntentId; snapshot: CreativeIntentSnapshot; failure: CreativeFailure }
  | { kind: 'failed'; failure: CreativeFailure }
  | { kind: 'run'; run: CreativeRun }

/** 参考草稿投影（`use-references.ts` 的 ReferenceDraftState 同形再声明：
 * 事实源在 `references.ts` 的类型之上，避免页面类型反依赖 hook 文件）。 */
export interface CreativeRefDraftState {
  readonly items: readonly ReferenceItem[]
  /** 解析中（`reading`）项数；大于 0 时禁止提交。 */
  readonly pendingCount: number
  /** 图库删除失败项数；大于 0 时禁止提交（§1.5）。 */
  readonly blockedCount: number
  /** `pendingCount > 0 || blockedCount > 0`。 */
  readonly submitBlocked: boolean
  /** 阻断原因（`reading` 优先）；未阻断为 `null`。 */
  readonly blockReason: 'reading' | 'failed' | null
  /** 最近一次批量添加结果（播报区只读一次；无记录为 `null`）。 */
  readonly lastResult: ReferenceAddResult | null
}

/**
 * 新建生成的阻断原因（与提交守卫同一状态源派生；入口按钮按它禁用并提示，
 * store 入口仍以「原因非空」复核——渲染与点击之间状态变化由守卫兜底）。
 * `rejected` / 全部落定的 run 与全部就绪的参考不阻断；`refsOverLimit` 是参考
 * 张数超过当前模型上限（两通道均为 10），必须显式移除，绝不静默截断；
 * `stalePromptRefs` 是提示词中存在失效参考标签（所引项被移除 / 清空或图库作
 * 品已删），必须删除失效标签或重新插入，绝不悄悄改指其他参考。
 */
export type CreativeSubmitBlockReason = 'inFlight' | 'unverified' | 'tracking' | 'refsReading' | 'refsFailed' | 'refsOverLimit' | 'stalePromptRefs'

/**
 * 提示词拖入的来源项（1221 拖入引用实施单）：内部拖放载荷（图库作品 ID、草
 * 稿已有项 key）或 OS 本机图片文件。载荷形状校验在 `drop-source.ts`，这里只
 * 接收已校验的值。
 */
export type CreativePromptDropSource =
  | { readonly kind: 'file'; readonly file: File }
  | { readonly kind: 'gallery'; readonly assetId: CreativeAssetId }
  | { readonly kind: 'draft'; readonly key: string }

/** 一次提示词拖入的入库结果：按输入顺序的稳定 key 与裁决后的草稿投影。 */
export interface CreativePromptDropResult {
  /** 每个来源对应的参考项 key；`null` = 该项未入库（拒绝 / 超限 / 不在册）。 */
  readonly keys: readonly (string | null)[]
  /** 裁决后的参考草稿投影（含新插入的读取中占位项）。 */
  readonly items: readonly ReferenceItem[]
}

/** store 对外快照（组件经 useSyncExternalStore 读取；引用变化驱动渲染）。 */
export interface CreativeWorkbenchState {
  readonly bootstrap: CreativeBootstrapState
  readonly recent: readonly CreativeRunSummary[]
  readonly draft: CreativeDraft | null
  readonly submit: CreativeSubmitState
  readonly refs: CreativeRefDraftState
  /** 新建生成的当前阻断原因；`null` = 可提交（表单主按钮、确认层与画布/
   * 失败槽的再次生成入口同源判定）。 */
  readonly submitBlockReason: CreativeSubmitBlockReason | null
  /** 保存重试在途的槽位标记（键 `runId:index`，值是发起请求的归属令牌）：
   * 按钮防重读键即可；迟到旧响应只允许移除自己令牌的标记（问题：同槽被新
   * 代次的新请求重新登记后，旧代次 finally 不得移除新请求的标记）。 */
  readonly retrySavePending: ReadonlyMap<string, number>
  /** 本面板已确认删除的作品 ID（删除完成登记；换员工清空）。页面侧读取投影
   * 落地前按它净化，与 store 内部净化的防活语义一致（U12）。 */
  readonly deletedAssets: ReadonlySet<CreativeAssetId>
  /** 查回（只读核实命中）后仍在跟踪落定的非 active run 最新快照：页面已选
   * 历史按 `runId` 匹配取用，跟随 tracking/保存中到 saved、失败、暂停等落定
   * 自动刷新；换员工清空、移除该 run 即删（迟到回调不抢当前预览）。 */
  readonly watched: ReadonlyMap<CreativeRunId, CreativeRun>
}

/** store 动作面（组件保持纯展示；全部引用稳定）。 */
export interface CreativeWorkbenchActions {
  /** 更新提示词原文（不 trim；提交时去空白）。纯文本整置：草稿段落重置为
   * 单一文本段，既有标签随整置清空（历史回填 / 复用参数绝不错绑参考）。 */
  setPrompt(text: string): void
  /**
   * 以带标签的段落整置提示词草稿（提示词编辑器解析 DOM 后回写；编辑事实
   * 源）。拍平文本随当前参考草稿一并更新：有效标签转『[图片N]』（N 为该项
   * 当前列表编号），失效标签拍空串并由提交阻断兜底。数组按调用引用原样存
   * 储（不可变约定，供编辑器做同源比较）。
   * @param segments - the parsed prompt segments.
   */
  setPromptSegments(segments: readonly CreativePromptSegment[]): void
  /** 切换模型：兼容值保留，不兼容的档位与高级值重置为该模型默认。 */
  setModel(modelId: string): void
  setRatio(ratio: CreativeRatio | null): void
  setResolution(resolution: ImageResolution): void
  /** 设置数量；超出协议域的值不生效（表单按 `maxCount` 约束）。 */
  setCount(count: number): void
  setFormat(format: ImageOutputFormat): void
  /** 设置背景；透明与 JPEG 不组合（§1.4），必要时回退输出格式。 */
  setBackground(background: ImageBackground): void
  setOptimize(optimize: ImageOptimizeMode): void
  toggleAdvanced(): void
  /** 新建创作：清空表单、参考草稿与提交显示，恢复 F 默认值（不删历史）。 */
  resetDraft(): void
  /** 重新加载 bootstrap（错误重试入口）。 */
  reloadBootstrap(): void
  /** 重新读取近史第一页（删除作品后刷新封面引用）。 */
  reloadRecent(): void
  /** 重新读取当前提交 run 的投影（删除后刷新槽位引用；不影响轮询节律）。 */
  refreshActiveRun(): void
  /** 把一条历史 run 纳入只读跟随：未落定的快照进 watched 投影并按 run 单飞
   * 轮询到落定（落定即停并重读近史）；已落定的 run 无需跟随，无操作。 */
  watchRun(run: CreativeRun): void
  /** 恢复查询中断的 run（同一 runId 只读恢复；不补发 create）。 */
  resumeQuery(): void
  /** 对结果未确认（unverified）的意图再次核查本机登记；不补发 create。 */
  verify(): void
  /** 以当前草稿与参考草稿发起一次生成意图（单意图守卫在入口）。 */
  submit(): void
  /** 对保存失败槽重试取回同一产物（同槽在途时无操作）：调用方按其投影核
   * 对槽位状态（仅 `saveFailed` 开放）；当前 run 的结果合并进跟踪投影，历史
   * 批次的投影刷新由页面按 `retrySavePending` 完成联动执行。 */
  retrySave(runId: CreativeRunId, index: number): void
  /**
   * 按既有 run 的提示词与参数新建一次 1 张生成（U04：新意图、新键、新额度；
   * 原批次不改写）。参考图带上当前草稿的就绪参考；调用前由确认层核对参考
   * 可用性（不可用时走回填路径，本动作不隐式切成文生图）。
   * @param run - the settled run to regenerate one image from.
   */
  regenerateOne(run: CreativeRun): void
  /**
   * 当前草稿是否含有异于上次提交的未保存编辑（复用参数 / 继续创作的覆盖确
   * 认判定，§1.3.6）。无上次提交时，非空提示词或任一参考即视为未保存编辑。
   */
  isDraftDirty(): boolean
  /** 追加本机图片文件（选择、拖入、粘贴共用入口），按调用顺序入列。 */
  addReferenceFiles(files: readonly File[]): void
  /**
   * 提示词拖放入库裁决（1221 拖入引用实施单）：拖入编辑器的内部引用与 OS 图
   * 片文件逐项入库——图库作品已在草稿即复用既有项（不重复添加、满员仍复用）；
   * 不在草稿且有容量时按 `addGalleryReferences` 同一链路登记（提交时 Host 归
   * 属裁决）；本机文件走与 `addReferenceFiles` 完全相同的预检 / 容量 / 占位 /
   * 批处理；`draft` key 核对在册后原样复用。拒绝与超限逐原因聚合进一次播报
   * （`lastResult`），未入库项返回 `null`——调用方不给它们插标签，不遗留错
   * 误标签。返回按输入顺序的稳定 key 与裁决后的草稿投影（调用方按它立即渲
   * 染读取中占位标签，不等重渲染）。
   * @param sources - the dropped sources in user order.
   * @returns the admitted keys (null = rejected) and the post-admission draft projection.
   */
  addReferencesForPromptDrop(sources: readonly CreativePromptDropSource[]): CreativePromptDropResult
  /** 追加图库作品引用（图库选择回调接线），按调用顺序入列。 */
  addGalleryReferences(assetIds: readonly CreativeAssetId[]): void
  /** 移除一项参考（解析中移除即取消：迟到结果不再落地）。 */
  removeReference(key: string): void
  /** 前移（`-1`）或后移（`1`）一项参考；越界方向无效。 */
  moveReference(key: string, direction: -1 | 1): void
  /** 图库删除联动：被引用作品的项转失败并阻止提交（§1.5）。 */
  markGalleryReferenceDeleted(assetId: CreativeAssetId): void
  /** 清空参考草稿并回收资源（复用参数 / 继续创作的替换前清理）。 */
  resetReferences(): void
  /**
   * 登记一件已确认删除的作品（删除完成回调）：作品 ID 进入本面板已删集合，
   * 此后任何 run 快照落地前都按它净化——迟到的旧轮询/历史快照不得复活已删
   * 卡（U12，图库来源的删除同样联动其他批次预览）；当前 run 命中槽位时再把
   * 该槽立即转为已删除投影（不等下一次轮询）。作品不在当前 run（含无进行中
   * run）时仍登记：其他批次的展示由各自读取落地时净化。
   * @param assetId - the asset whose deletion has completed.
   */
  noteAssetDeleted(assetId: CreativeAssetId): void
  /**
   * 本机移除一条不可核查的终态空 run（确认层在页面；Host 裁决可移除性）：
   * 成功即把该 run 从近史与提交显示中清理——提交态恰为该 run 时回到 idle，
   * 结果未确认（unverified）意图恰为该 run 时同样回到 idle（核查目标已消
   * 失，继续阻断失去意义）；草稿与参考草稿不动。失败（不可移除、传输失败）
   * 返回 false 且状态零变化，由调用方播报。重复移除已不存在的 run 幂等收敛
   * 为 true。
   * @param runId - the local run id to remove.
   * @returns whether the run is absent from the store afterwards.
   */
  removeRun(runId: CreativeRunId): Promise<boolean>
  /**
   * 只读核实一条 unknown run 是否已有既有受理（tools 的
   * `workbench_image_task_lookup`；有界：同 run 由调用方自行决定再查时机）。
   * `confirmed` 表示 Host 已受控找回（远端 ID 已写、跟踪已恢复）——调用方随
   * 后刷新预览；`unconfirmed` 是确定性无可确认（保持 unknown 可再查）；
   * `unavailable` 是工具未开放、旧服务或传输失败（同样保持 unknown）。任何
   * 结论都不重发请求。
   * @param runId - the unknown run id to verify.
   * @returns the lookup outcome.
   */
  lookupRun(runId: CreativeRunId): Promise<CreativeLookupOutcome>
  /**
   * 组装 create 发送输入的有序 `references`；此刻才编码本机文件 dataUri。
   * @throws {ReferenceAssemblyError} 存在未就绪项时（不隐式丢参考）。
   */
  toReferenceArgs(): Promise<readonly CreativeReferenceArg[]>
}

// ---------------------------------------------------------------------------
// 参考草稿批处理（与 use-references.ts 同一编排：顺序由插入冻结，乱序完成
// 不重排；全部回调携带代次序号，迟到结果不落地、不创建 URL）。
// ---------------------------------------------------------------------------

/** 上次受理成功的草稿快照（提交受理时冻结；不含参考内容，只记张数）。 */
interface LastSubmittedSnapshot {
  readonly prompt: string
  readonly modelId: string
  readonly ratio: CreativeRatio | null
  readonly resolution: ImageResolution
  readonly count: CreativeSlotCount
  readonly format: ImageOutputFormat
  readonly background: ImageBackground
  readonly optimize: ImageOptimizeMode
  readonly referenceCount: number
}

/** 参考批处理的单条目（稳定键 + 内存来源）。 */
interface RefBatchEntry {
  readonly key: string
  readonly source: ReferenceSource
}

/** 一批的拒绝计数（按首次出现顺序输出为稳定拒绝组）。 */
type RefRejectionCounts = Map<ReferenceAddResult['rejected'][number]['code'], number>

/** 空的 `reading` 文件占位项。 */
function readingFileItemOf(entry: RefBatchEntry): ReferenceItem {
  if (entry.source.kind !== 'file') throw new Error('reading item requires a file source')
  return {
    key: entry.key,
    kind: 'file',
    phase: 'reading',
    name: entry.source.file.name,
    assetId: null,
    previewUrl: null,
    thumbState: 'none',
    width: null,
    height: null,
    hasAlpha: null,
    bytes: entry.source.file.size,
    errorCode: null,
  }
}

/** 登记即就绪的图库引用项（缩略图状态独立加载）。 */
function readyGalleryItemOf(entry: RefBatchEntry): ReferenceItem {
  if (entry.source.kind !== 'gallery') throw new Error('gallery item requires a gallery source')
  return {
    key: entry.key,
    kind: 'gallery',
    phase: 'ready',
    name: '',
    assetId: entry.source.assetId,
    previewUrl: null,
    thumbState: 'loading',
    width: null,
    height: null,
    hasAlpha: null,
    bytes: null,
    errorCode: null,
  }
}

/** 一个本机文件的内容摘要；读取失败按解码失败拒绝（返回 `null`）。 */
async function digestOfRefFile(source: ReferenceSource): Promise<string | null> {
  if (source.kind !== 'file') return null
  try {
    return await digestHexOf(new Uint8Array(await source.file.arrayBuffer()))
  } catch {
    return null
  }
}

/** 拒绝计数 → 拒绝组（按首次出现顺序）。 */
function refGroupsOf(counts: RefRejectionCounts): ReferenceAddResult['rejected'] {
  return [...counts].map(([code, count]) => ({ code, count }))
}

// ---------------------------------------------------------------------------
// store 主体。
// ---------------------------------------------------------------------------

/** hook 消费的员工读面结构（与 WorkbenchPage 的 EmployeeObservable 同构）。 */
export interface StoreEmployee {
  /** 员工读面变化通知；返回退订函数。 */
  subscribe(listener: () => void): () => void
  /** 当前员工投影；未解析为 `null`。 */
  getSnapshot(): { readonly employeeId: string } | null
}

/** store 构造注入面。 */
export interface CreativeWorkbenchStoreOptions {
  /** 员工读面；换人 / 失联快照清空触发全量重置（与页面同源订阅）。 */
  readonly employee: StoreEmployee | null | undefined
  /** run 短轮询间隔（毫秒）；测试注入，生产走缺省值。 */
  readonly pollIntervalMs?: number | undefined
  /** 安全预处理；缺省 `prepareReferenceImage`（浏览器实现，1221 实施单）。 */
  readonly prepareImage?: ReferenceImagePreparer | undefined
  /**
   * 参考标签的拍平文案（接收 1 起编号，返回标签纯文本，如『[图片3]』）：生产
   * 由接线方按当前 locale 提供词典取值，拍平文本随之跟随界面语言；缺省为
   * 中文固定格式（测试与降级共用）。
   */
  readonly promptRefLabel?: ((index: number) => string) | undefined
}

/**
 * 注册周期状态控制器：见模块文档。同一员工面板往返共享同一实例；实例方法
 * 全部引用稳定（构造期绑定），快照引用仅在状态变化时更换。
 */
export class CreativeWorkbenchStore {
  readonly #employee: StoreEmployee | null | undefined
  readonly #pollIntervalMs: number
  readonly #prepare: ReferenceImagePreparer
  readonly #promptRefLabel: (index: number) => string
  readonly #listeners = new Set<() => void>()
  /** 员工代次镜像：换人 / 失联清空触发全量重置。 */
  #employeeId: string | null
  readonly #unsubscribeEmployee: () => void

  /** 全局请求代次：换人 / 提交 / 核查 / 恢复递增，使在途响应失效。 */
  readonly #seq = { current: 0 }
  #pollTimer: ReturnType<typeof setTimeout> | null = null

  #bootstrap: CreativeBootstrapState = { kind: 'loading' }
  #recent: readonly CreativeRunSummary[] = []
  #draft: CreativeDraft | null = null
  #submitState: CreativeSubmitState = { kind: 'idle' }
  #retrySavePending = new Map<string, number>()
  /** 在途保存重试的归属令牌源：每次发起递增，finally 按令牌出列。 */
  #retrySaveToken = 0
  /** 上次受理成功的草稿快照（覆盖确认的 dirty 判定基准；新建创作清空）。 */
  #lastSubmitted: LastSubmittedSnapshot | null = null
  /**
   * 本面板已知已删除的槽位键（`runId:index`；删除完成登记）。任何 run 快照
   * 落地前按它净化：已删槽强制保持已删除投影，迟到旧快照不复活作品（U12）。
   * 换员工清空（新代次的作品不属于本代次登记）。
   */
  #deletedSlots = new Set<string>()
  /**
   * 本面板已确认删除的作品 ID（`noteAssetDeleted` 登记；与槽位键并行的作品
   * 轴）：当前 run 命中不到槽位（其他批次的删除、图库来源删除）时，各读取
   * 落地投影按它净化。换员工清空。
   */
  #deletedAssets = new Set<CreativeAssetId>()
  /**
   * 本面板已确认移除的 run ID（`removeRun` 登记）：近史投影按它净化，移除后
   * 的近史重读失败不致旧列表复活空白记录；Host 移除成功后的重读必然已不含
   * 该 run。换员工清空。
   */
  #removedRuns = new Set<CreativeRunId>()

  /**
   * 本代次已自动只读核实过的 unknown run（`#reloadRecent` 成功后有界触发：
   * 每 run 每代次至多一次，失败/不可确认不自动重试；换员工清空）。手动
   * 「找回结果」不受它限制。
   */
  #lookupAttempted = new Set<CreativeRunId>()

  /**
   * 查回命中的非 active run 的跟踪条目（每 run 单飞：一条定时器、轮询到落定
   * 为止）。`#watchedView` 是对外只读投影（变更时整体重建，引用稳定）。
   */
  #watchedRuns = new Map<CreativeRunId, { run: CreativeRun; timer: ReturnType<typeof setTimeout> | null }>()
  #watchedView: ReadonlyMap<CreativeRunId, CreativeRun> = new Map()

  // 参考草稿内存（含 `File` 对象与对象 URL；仅本实例生命周期，不持久化）。
  #refItems: readonly ReferenceItem[] = []
  #refLastResult: ReferenceAddResult | null = null
  readonly #refSources = new Map<string, ReferenceSource>()
  readonly #refDigests = new Map<string, string>()
  readonly #refUrls = new Set<string>()
  #refNextKey = 0

  #snapshot: CreativeWorkbenchState

  constructor(options: CreativeWorkbenchStoreOptions) {
    this.#employee = options.employee
    this.#pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS
    this.#prepare = options.prepareImage ?? prepareReferenceImage
    this.#promptRefLabel = options.promptRefLabel ?? DEFAULT_PROMPT_REF_LABEL
    this.#employeeId = options.employee?.getSnapshot()?.employeeId ?? null
    this.#snapshot = this.#deriveSnapshot()
    // 员工代次轴：换人 / 失联快照清空 → 取消轮询、递增代次、全量重置并重载。
    this.#unsubscribeEmployee = options.employee?.subscribe(() => {
      const next = this.#employee?.getSnapshot()?.employeeId ?? null
      if (next === this.#employeeId) return
      this.#resetForEmployee(next)
    }) ?? (() => undefined)
    if (this.#employeeId !== null) this.#loadBootstrap()
  }

  // -- 对外快照 ---------------------------------------------------------------

  /** 订阅快照变化；返回退订函数。 */
  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener)
    return () => { this.#listeners.delete(listener) }
  }

  /** 当前快照（两次变化之间引用稳定；useSyncExternalStore 直读）。 */
  getSnapshot = (): CreativeWorkbenchState => {
    return this.#snapshot
  }

  /** 当前动作面（引用稳定；组件可直接解构）。 */
  readonly actions: CreativeWorkbenchActions = {
    setPrompt: text => {
      // 纯文本整置（历史回填 / 复用参数）：落为单一文本段，既有标签随整置
      // 清空——回填文本不与任何参考项隐式绑定。
      this.#patchDraft({ prompt: text, promptSegments: text === '' ? [] : [{ kind: 'text', text }] })
    },
    setPromptSegments: segments => { this.#setPromptSegments(segments) },
    setModel: modelId => { this.#setModel(modelId) },
    setRatio: ratio => { this.#patchDraft({ ratio }) },
    setResolution: resolution => { this.#patchDraft({ resolution }) },
    setCount: count => { this.#setCount(count) },
    setFormat: format => { this.#patchDraft({ format }) },
    setBackground: background => { this.#setBackground(background) },
    setOptimize: optimize => { this.#patchDraft({ optimize }) },
    toggleAdvanced: () => {
      if (this.#draft !== null) this.#patchDraft({ advancedOpen: !this.#draft.advancedOpen })
    },
    resetDraft: () => { this.#resetDraft() },
    reloadBootstrap: () => { this.#reloadBootstrap() },
    reloadRecent: () => { this.#reloadRecent() },
    refreshActiveRun: () => { void this.#refreshActiveRun() },
    resumeQuery: () => { this.#resumeQuery() },
    verify: () => { this.#verify() },
    submit: () => { this.#submitDraft() },
    regenerateOne: run => { this.#regenerateOne(run) },
    isDraftDirty: () => this.#isDraftDirty(),
    retrySave: (runId, index) => { void this.#retrySave(runId, index) },
    addReferenceFiles: files => { this.#addReferenceFiles(files) },
    addReferencesForPromptDrop: sources => { return this.#addReferencesForPromptDrop(sources) },
    addGalleryReferences: assetIds => { this.#addGalleryReferences(assetIds) },
    removeReference: key => { this.#removeReference(key) },
    moveReference: (key, direction) => { this.#moveReference(key, direction) },
    markGalleryReferenceDeleted: assetId => { this.#markGalleryReferenceDeleted(assetId) },
    noteAssetDeleted: assetId => { this.#noteAssetDeleted(assetId) },
    removeRun: runId => this.#removeRun(runId),
    lookupRun: runId => this.#lookupRun(runId),
    watchRun: run => { this.#watchRun(run) },
    resetReferences: () => {
      this.#releaseAllRefs()
      this.#commit()
    },
    toReferenceArgs: () => referenceArgsOf(this.#refItems, this.#refSources),
  }

  // -- 释放 -------------------------------------------------------------------

  /**
   * 释放实例：取消轮询计时器、退订员工读面、递增代次使全部在途响应失效，并
   * 回收全部参考对象 URL 与内存来源（撤权 / 换人 / 插件卸载路径共用）。
   */
  dispose(): void {
    this.#clearPollTimer()
    this.#clearWatchedAll()
    this.#unsubscribeEmployee()
    this.#seq.current += 1
    this.#releaseAllRefs()
    this.#listeners.clear()
  }

  // -- 内部：快照派生与提交广播 -------------------------------------------------

  #deriveSnapshot(): CreativeWorkbenchState {
    const pendingCount = this.#refItems.filter(item => item.phase === 'reading').length
    const blockedCount = this.#refItems.filter(item => item.phase === 'failed').length
    const recent = this.#removedRuns.size === 0 ? this.#recent : this.#recent.filter(row => !this.#removedRuns.has(row.runId))
    return {
      bootstrap: this.#bootstrap,
      recent,
      draft: this.#draft,
      submit: this.#submitState,
      submitBlockReason: this.#submitBlockReasonOf(),
      retrySavePending: this.#retrySavePending,
      deletedAssets: this.#deletedAssets,
      watched: this.#watchedView,
      refs: {
        items: this.#refItems,
        pendingCount,
        blockedCount,
        submitBlocked: pendingCount > 0 || blockedCount > 0,
        blockReason: pendingCount > 0 ? 'reading' : blockedCount > 0 ? 'failed' : null,
        lastResult: this.#refLastResult,
      },
    }
  }

  #commit(): void {
    this.#snapshot = this.#deriveSnapshot()
    for (const listener of [...this.#listeners]) listener()
  }

  #clearPollTimer(): void {
    if (this.#pollTimer !== null) {
      clearTimeout(this.#pollTimer)
      this.#pollTimer = null
    }
  }

  // -- 员工代次轴 ---------------------------------------------------------------

  /** 换人 / 失联：清空全部状态并重载 bootstrap（在途响应由代次序号失效）。 */
  #resetForEmployee(nextEmployeeId: string | null): void {
    this.#clearPollTimer()
    this.#seq.current += 1
    this.#employeeId = nextEmployeeId
    this.#releaseAllRefs()
    this.#bootstrap = { kind: 'loading' }
    this.#recent = []
    this.#draft = null
    this.#submitState = { kind: 'idle' }
    this.#retrySavePending = new Map()
    this.#deletedSlots.clear()
    this.#deletedAssets.clear()
    this.#removedRuns.clear()
    this.#lookupAttempted.clear()
    this.#clearWatchedAll()
    this.#commit()
    if (nextEmployeeId !== null) this.#loadBootstrap()
  }

  #loadBootstrap(): void {
    const seq = this.#seq.current
    void loadCreativeBootstrap().then(
      data => {
        if (this.#seq.current !== seq) return
        this.#bootstrap = { kind: 'ready', data }
        this.#recent = data.recent
        this.#draft = creativeDraftOf(data)
        this.#submitState = { kind: 'idle' }
        this.#commit()
        this.#lookupRecentUnknowns(data.recent)
      },
      error => {
        if (this.#seq.current !== seq) return
        this.#bootstrap = { kind: 'failed', failure: failureOf(error) }
        this.#commit()
      },
    )
  }

  #reloadBootstrap(): void {
    if (this.#employeeId === null) return
    this.#clearPollTimer()
    this.#seq.current += 1
    this.#bootstrap = { kind: 'loading' }
    this.#commit()
    this.#loadBootstrap()
  }

  /** 重新读取近史第一页（失败保留当前列表，不打断页面；成功后已移除登记清空）。 */
  #reloadRecent(): void {
    if (this.#employeeId === null) return
    const seq = this.#seq.current
    void fetchCreativeRecent({}).then(
      page => {
        if (this.#seq.current !== seq) return
        this.#recent = page.runs
        this.#removedRuns.clear()
        this.#commit()
        this.#lookupRecentUnknowns(page.runs)
      },
      () => undefined,
    )
  }

  /**
   * 有界自动核实（本次发生与重开后的首次近史读取各一次）：本代次还没核实过
   * 的 unknown run 各发起一次只读查找。静默、不改变可见状态、失败不重试；
   * confirmed 的写入在 Host 侧完成后经再次 reloadRecent 呈现（attempted 登记
   * 防递归）。手动「找回结果」不受此登记限制。
   */
  #lookupRecentUnknowns(runs: readonly CreativeRunSummary[]): void {
    for (const row of runs) {
      if (row.phase !== 'submissionUnknown' || this.#lookupAttempted.has(row.runId)) continue
      this.#lookupAttempted.add(row.runId)
      void this.#lookupRun(row.runId)
    }
  }

  /** 重新读取当前提交 run 的投影（删除后刷新槽位引用；失败保留原快照）。 */
  async #refreshActiveRun(): Promise<void> {
    if (this.#submitState.kind !== 'run') return
    const runId = this.#submitState.run.runId
    const seq = this.#seq.current
    let run: CreativeRun
    try {
      run = await fetchCreativeRun(runId)
    } catch (_refreshUnavailable: unknown) {
      // 失败时保留当前快照；进行态轮询继续推进，已删除槽位不恢复。
      return
    }
    if (this.#seq.current !== seq || this.#submitState.kind !== 'run' || this.#submitState.run.runId !== runId) return
    this.#submitState = { kind: 'run', run: sanitizeRun(run, this.#deletedSlots, this.#deletedAssets) }
    this.#commit()
  }

  /**
   * 登记一件已确认删除的作品（U12）：作品 ID 无条件进入已删集合（当前 run
   * 命中不到槽位也登记——其他批次的删除由各自读取落地时净化）；当前 run 命
   * 中槽位时同时登记槽位键并立即把该槽投影为已删除（不等下一次轮询）。此后
   * 任何 run 快照经 {@linkcode sanitizeRun} 净化落地，迟到旧快照不能复活
   * 已删卡。
   */
  #noteAssetDeleted(assetId: CreativeAssetId): void {
    this.#deletedAssets.add(assetId)
    if (this.#submitState.kind !== 'run') {
      this.#commit()
      return
    }
    const run = this.#submitState.run
    const slot = run.slots.find(candidate => candidate.assetId === assetId)
    if (slot === undefined) {
      this.#commit()
      return
    }
    this.#deletedSlots.add(`${run.runId}:${String(slot.index)}`)
    this.#submitState = { kind: 'run', run: sanitizeRun(run, this.#deletedSlots, this.#deletedAssets) }
    this.#commit()
  }

  /**
   * 本机移除一条不可核查的终态空 run（见动作面 JSDoc）：Host 裁决可移除性并
   * 持久化；成功即登记净化、按需清理提交显示并重读近史。传输失败与不可移除
   * 都不改任何状态（false 由调用方播报）。
   */
  async #removeRun(runId: CreativeRunId): Promise<boolean> {
    if (this.#employeeId === null) return false
    const seq = this.#seq.current
    try {
      await removeCreativeRun(runId)
    } catch {
      return false
    }
    if (this.#seq.current !== seq) return true
    this.#removedRuns.add(runId)
    this.#clearWatchedOne(runId)
    if (this.#submitState.kind === 'run' && this.#submitState.run.runId === runId) {
      this.#submitState = { kind: 'idle' }
    } else if (this.#submitState.kind === 'unverified' && runIdFromIntentId(this.#submitState.intentId) === runId) {
      // 核查目标已被移除：继续阻断新提交失去意义，回到 idle（远端任务不受影响）。
      this.#submitState = { kind: 'idle' }
    }
    this.#reloadRecent()
    return true
  }

  /**
   * 只读核实（见动作面 JSDoc）：Host 裁决并可能受控找回。`confirmed` 时直接
   * 使用返回的 run（先核对对象身份：runId 必须就是请求的 run，串号按不可确
   * 认处理）——active / unverified 意图立即承接并恢复既有跟踪轮询（单飞），
   * 已选历史进入 watched 快照并按 run 单飞轮询到落定（saved / 失败 / 暂停），
   * 同时重读近史。传输失败与不可确认都不改变任何状态，由调用方决定是否播报。
   * 迟到回调以代次与目标身份核对防抢：换员工 / 卸载后一律丢弃，目标已切换 /
   * 已移除时只更新各自的键控状态，绝不顶替当前预览。
   */
  async #lookupRun(runId: CreativeRunId): Promise<CreativeLookupOutcome> {
    if (this.#employeeId === null) return 'unavailable'
    const seq = this.#seq.current
    let result: CreativeLookupRunResult
    try {
      result = await lookupCreativeRun(runId)
    } catch {
      return 'unavailable'
    }
    if (this.#seq.current !== seq) return 'unconfirmed'
    if (!result.found) return 'unconfirmed'
    if (result.run.runId !== runId) return 'unconfirmed'
    this.#applyRecoveredRun(runId, result.run)
    return 'confirmed'
  }

  /** 查回命中后的落地承接：active / unverified 立即接管，其余进 watched 快照。 */
  #applyRecoveredRun(runId: CreativeRunId, rawRun: CreativeRun): void {
    const run = sanitizeRun(rawRun, this.#deletedSlots, this.#deletedAssets)
    if (this.#submitState.kind === 'run' && this.#submitState.run.runId === runId) {
      this.#submitState = { kind: 'run', run }
      this.#commit()
      this.#startActivePolling(runId)
      this.#reloadRecent()
      return
    }
    if (this.#submitState.kind === 'unverified' && runIdFromIntentId(this.#submitState.intentId) === runId) {
      this.#submitState = { kind: 'run', run }
      this.#commit()
      this.#startActivePolling(runId)
      this.#reloadRecent()
      return
    }
    this.#setWatched(runId, run)
    this.#commit()
    this.#reloadRecent()
    if (!this.#isTrackingComplete(run)) this.#scheduleWatch(runId)
  }

  /** 历史 run 的只读跟随入口：未落定才登记 watched 并排轮询；已落定无操作。 */
  #watchRun(rawRun: CreativeRun): void {
    const run = sanitizeRun(rawRun, this.#deletedSlots, this.#deletedAssets)
    if (this.#isTrackingComplete(run)) return
    this.#setWatched(run.runId, run)
    this.#commit()
    this.#scheduleWatch(run.runId)
  }

  /** active 跟踪轮询的恢复入口（全局单飞：已有循环在跑即不重入）。 */
  #startActivePolling(runId: CreativeRunId): void {
    if (this.#pollTimer !== null) return
    if (this.#submitState.kind !== 'run' || this.#submitState.run.runId !== runId) return
    if (this.#isTrackingComplete(this.#submitState.run)) {
      this.#reloadRecent()
      return
    }
    this.#pollTimer = setTimeout(() => { this.#pollRun(runId, this.#seq.current) }, this.#pollIntervalMs)
  }

  /** watched 只读投影重建（引用稳定：仅在实际变更时调用）。 */
  #rebuildWatchedView(): void {
    this.#watchedView = new Map([...this.#watchedRuns].map(([runId, entry]) => [runId, entry.run]))
  }

  #setWatched(runId: CreativeRunId, run: CreativeRun): void {
    const timer = this.#watchedRuns.get(runId)?.timer ?? null
    this.#watchedRuns.set(runId, { run, timer })
    this.#rebuildWatchedView()
  }

  #clearWatchedOne(runId: CreativeRunId): void {
    const entry = this.#watchedRuns.get(runId)
    if (entry === undefined) return
    if (entry.timer !== null) clearTimeout(entry.timer)
    this.#watchedRuns.delete(runId)
    this.#rebuildWatchedView()
  }

  #clearWatchedAll(): void {
    for (const entry of this.#watchedRuns.values()) {
      if (entry.timer !== null) clearTimeout(entry.timer)
    }
    this.#watchedRuns.clear()
    this.#rebuildWatchedView()
  }

  /** 每 run 单飞：已有定时器不重入；回调内 run 已被移除 / 清空即终止。 */
  #scheduleWatch(runId: CreativeRunId): void {
    const entry = this.#watchedRuns.get(runId)
    if (entry === undefined || entry.timer !== null) return
    entry.timer = setTimeout(() => { this.#pollWatch(runId, this.#seq.current) }, this.#pollIntervalMs)
  }

  /** watched run 的落定轮询：有界只读查询（Host 查询预算内），落定即停。 */
  #pollWatch(runId: CreativeRunId, seq: number): void {
    void (async () => {
      const entry = this.#watchedRuns.get(runId)
      if (entry === undefined) return
      entry.timer = null
      try {
        const run = await fetchCreativeRun(runId)
        if (this.#seq.current !== seq || !this.#watchedRuns.has(runId)) return
        this.#setWatched(runId, sanitizeRun(run, this.#deletedSlots, this.#deletedAssets))
        this.#commit()
        if (this.#isTrackingComplete(run)) {
          this.#reloadRecent()
          return
        }
      } catch {
        // 单次查询失败不断言远端结果：保留原快照，继续短轮询到落定或预算
        // 终点（Host 侧查询预算耗尽会进 paused，paused 是落定）。
        if (this.#seq.current !== seq) return
      }
      if (this.#seq.current !== seq || !this.#watchedRuns.has(runId)) return
      this.#scheduleWatch(runId)
    })()
  }

  // -- 草稿 -------------------------------------------------------------------

  #patchDraft(patch: Partial<CreativeDraft>): void {
    if (this.#draft === null) return
    this.#draft = { ...this.#draft, ...patch }
    this.#commit()
  }

  /** 带标签段落整置提示词草稿：编辑事实源与拍平投影一并写入（一次 commit）。 */
  #setPromptSegments(segments: readonly CreativePromptSegment[]): void {
    this.#patchDraft({ promptSegments: segments, prompt: this.#flattenPromptOf(segments) })
  }

  /** 标签所引参考项是否有效：在当前参考列表中且就绪（移除 / 清空 / 图库作
   * 品删除后失效）。失效与否完全由参考草稿派生，不另存状态。 */
  #isRefTagLive(refKey: string): boolean {
    return this.#refItems.some(item => item.key === refKey && item.phase === 'ready')
  }

  /**
   * 提示词段落 → 拍平纯文本：文本段原样拼接；有效参考标签转为该项的当前
   * 列表编号（1 起，重排自动重算——提交守卫通过时参考全部就绪，列表序即发
   * 送序，标签编号与顺序同有序 `references` 数组严格一致）；标签文本由
   * `promptRefLabel` 提供且带方括号，相邻标签与紧随文字不会黏连；失效标签拍空串（提交
   * 被 `stalePromptRefs` 阻断，拍平值不进入任何请求）。
   * @param segments - the prompt segments to flatten.
   * @returns the plain prompt text.
   */
  #flattenPromptOf(segments: readonly CreativePromptSegment[]): string {
    let out = ''
    for (const segment of segments) {
      if (segment.kind === 'text') {
        out += segment.text
        continue
      }
      if (!this.#isRefTagLive(segment.refKey)) continue
      const index = this.#refItems.findIndex(item => item.key === segment.refKey)
      out += this.#promptRefLabel(index + 1)
    }
    return out
  }

  /** 参考草稿变化（重排 / 移除 / 清空 / 图库失效）后重算拍平文本；无标签的
   * 草稿零变化（纯文本不受参考顺序影响）。 */
  #refreshPromptFlat(): void {
    if (this.#draft === null) return
    if (!this.#draft.promptSegments.some(segment => segment.kind === 'refTag')) return
    this.#draft = { ...this.#draft, prompt: this.#flattenPromptOf(this.#draft.promptSegments) }
  }

  #setModel(modelId: string): void {
    if (this.#bootstrap.kind !== 'ready' || this.#draft === null) return
    const model = modelOptionOf(this.#bootstrap.data, modelId)
    if (model === undefined) return
    const draft = this.#draft
    this.#patchDraft({
      modelId,
      // 兼容值保留；不兼容值重置为该模型默认（§1.4）。数量按模型上限可见收敛
      // （GPT 仅单张），不静默改变付费意图——调整结果由表单「已调整」提示呈现。
      resolution: model.sizeTiers.includes(draft.resolution)
        ? draft.resolution
        : (model.sizeTiers.includes(this.#bootstrap.data.defaults.resolution)
          ? this.#bootstrap.data.defaults.resolution
          : model.sizeTiers[0] ?? this.#bootstrap.data.defaults.resolution),
      format: model.outputFormats.includes(draft.format) ? draft.format : model.defaultOutputFormat,
      background: model.backgrounds.includes(draft.background) ? draft.background : model.defaultBackground,
      optimize: model.optimizeModes.includes(draft.optimize) ? draft.optimize : model.defaultOptimizeMode,
      count: draft.count <= model.maxCount ? draft.count : 1,
    })
  }

  #setCount(count: number): void {
    // 协议域 1–4 之外不生效（批量关闭时表单只渲染 1）。
    if (count !== 1 && count !== 2 && count !== 3 && count !== 4) return
    this.#patchDraft({ count })
  }

  #setBackground(background: ImageBackground): void {
    if (this.#bootstrap.kind !== 'ready' || this.#draft === null) return
    const model = modelOptionOf(this.#bootstrap.data, this.#draft.modelId)
    // 透明与 JPEG 不组合：切到透明时把 JPEG 回退为该模型的 PNG 默认（§1.4）。
    if (background === 'transparent' && this.#draft.format === 'jpeg' && model?.outputFormats.includes('png') === true) {
      this.#patchDraft({ background, format: 'png' })
      return
    }
    this.#patchDraft({ background })
  }

  /** 新建创作：清空表单与参考草稿、恢复 F 默认值并回到空闲（清本机轮询；
  * 已受理任务由 Host 继续保存，近史与历史仍可查看）。 */
  #resetDraft(): void {
    const abandoned = this.#submitState.kind === 'run' ? this.#submitState.run : null
    this.#clearPollTimer()
    this.#releaseAllRefs()
    this.#lastSubmitted = null
    if (this.#bootstrap.kind === 'ready') {
      this.#draft = creativeDraftOf(this.#bootstrap.data)
    }
    this.#submitState = { kind: 'idle' }
    this.#commit()
    if (abandoned === null) return
    // 已受理任务不随新建创作从页面消失：近史保留本批次；未落定的转入只读跟
    // 随，落定后近史自动刷新到作品。
    this.#reloadRecent()
    if (!this.#isTrackingComplete(abandoned)) {
      this.#setWatched(abandoned.runId, abandoned)
      this.#scheduleWatch(abandoned.runId)
    }
  }

  // -- 参考草稿：内部状态更新 ---------------------------------------------------

  #setRefItems(update: (current: readonly ReferenceItem[]) => readonly ReferenceItem[]): void {
    this.#refItems = update(this.#refItems)
  }

  #patchRefThumb(key: string, patch: { readonly thumbState: ReferenceThumbState; readonly previewUrl?: string }): void {
    this.#setRefItems(current => current.map(item => item.key === key ? { ...item, ...patch } : item))
    this.#commit()
  }

  /** 清空参考草稿并回收全部资源（新建创作 / 换人 / 释放共用）。 */
  #releaseAllRefs(): void {
    for (const item of this.#refItems) this.#releaseRefItem(item)
    this.#refItems = []
    this.#refLastResult = null
    // 全部标签失效：拍平文本同步重算（新建创作随后整草稿重置，无害）。
    this.#refreshPromptFlat()
  }

  /** 把占位项从列表移除并聚合拒绝原因（不创建任何 URL）。 */
  #rejectRefEntry(entry: RefBatchEntry, code: ReferenceAddResult['rejected'][number]['code'], counts: RefRejectionCounts): void {
    this.#refSources.delete(entry.key)
    this.#refDigests.delete(entry.key)
    this.#setRefItems(current => current.filter(item => item.key !== entry.key))
    // 批处理拒绝（重复 / 解码失败等）联动删除提示词中引用该 key 的标签段：
    // 拖入路径不留指向已拒绝项的错误标签；无标签的草稿零变化。
    this.#prunePromptTagOf(entry.key)
    // 异步失败移除同样位移其后项的编号：拍平文本统一同步重算。
    this.#refreshPromptFlat()
    counts.set(code, (counts.get(code) ?? 0) + 1)
  }

  /**
   * 删除提示词段落中引用指定 key 的标签段并重算拍平文本（批处理拒绝的占位项
   * 移除联动；用户手动移除参考不走此处——既有失效阻断语义保留）。
   * @param key - the reference item key whose tags should be pruned.
   */
  #prunePromptTagOf(key: string): void {
    const draft = this.#draft
    if (draft === null) return
    if (!draft.promptSegments.some(segment => segment.kind === 'refTag' && segment.refKey === key)) return
    const next = draft.promptSegments.filter(segment => !(segment.kind === 'refTag' && segment.refKey === key))
    this.#draft = { ...draft, promptSegments: next, prompt: this.#flattenPromptOf(next) }
  }

  /**
   * 批处理重复判定命中既有项：占位项移除，提示词段落中引用占位 key 的标签改
   * 绑到既有项的稳定 key 并重算拍平（提示词重拖同一文件复用原编号；DOM 侧标
   * 签由编辑器随段落投影整体重建，`data-ref-tag` 同步）。参考条路径无标签，
   * 只有占位移除（去重语义不变）。
   * @param placeholderKey - the placeholder key being folded away.
   * @param targetKey - the existing item key to rebind tags to.
   */
  #rebindPromptTagOf(placeholderKey: string, targetKey: string): void {
    this.#refSources.delete(placeholderKey)
    this.#refDigests.delete(placeholderKey)
    this.#setRefItems(current => current.filter(item => item.key !== placeholderKey))
    this.#refreshPromptFlat()
    const draft = this.#draft
    if (draft === null) return
    if (!draft.promptSegments.some(segment => segment.kind === 'refTag' && segment.refKey === placeholderKey)) return
    const next = draft.promptSegments.map(segment => segment.kind === 'refTag' && segment.refKey === placeholderKey
      ? { kind: 'refTag' as const, refKey: targetKey }
      : segment)
    this.#draft = { ...draft, promptSegments: next, prompt: this.#flattenPromptOf(next) }
  }

  /** 在册对象 URL 创建（登记回收集合）。 */
  #createRefPreviewUrl(blob: Blob): string {
    const url = URL.createObjectURL(blob)
    this.#refUrls.add(url)
    return url
  }

  /** 在册对象 URL 回收（未登记的 URL 不动）。 */
  #revokeRefPreviewUrl(url: string): void {
    if (this.#refUrls.delete(url)) URL.revokeObjectURL(url)
  }

  /** 释放单项资源（预览 URL、内存来源与摘要）。 */
  #releaseRefItem(item: ReferenceItem): void {
    if (item.previewUrl !== null) this.#revokeRefPreviewUrl(item.previewUrl)
    this.#refSources.delete(item.key)
    this.#refDigests.delete(item.key)
  }

  /**
   * 一次图库引用缩略图的受控读取：失败只标 `thumbState`（引用登记即就绪，可
   * 提交）；迟到或项已移除时不落地、不创建 URL。经同一受控文件路由（同源）。
   */
  async #loadRefGalleryThumb(entry: RefBatchEntry, seq: number): Promise<void> {
    if (entry.source.kind !== 'gallery') return
    let blob: Blob
    try {
      blob = (await fetchCreativeFile(entry.source.assetId, 'thumb')).blob
    } catch {
      if (this.#seq.current !== seq) return
      this.#patchRefThumb(entry.key, { thumbState: 'failed' })
      return
    }
    if (this.#seq.current !== seq) return
    // 先核对项存在，再创建对象 URL：迟到回调不产生任何资源。
    if (!this.#refItems.some(item => item.key === entry.key)) return
    const previewUrl = this.#createRefPreviewUrl(blob)
    this.#patchRefThumb(entry.key, { thumbState: 'loaded', previewUrl })
  }

  /** 当前草稿模型的参考图上限（模型级上限与部署上限取小；未就绪回退 0）。 */
  #refLimit(): number {
    if (this.#bootstrap.kind !== 'ready' || this.#draft === null) return 0
    const limits = this.#bootstrap.data.limits
    const model = modelOptionOf(this.#bootstrap.data, this.#draft.modelId)
    return Math.min(model?.maxReferences ?? limits.maxReferences, limits.maxReferences)
  }

  #addReferenceFiles(files: readonly File[]): void {
    const seq = this.#seq.current
    const rejected: RefRejectionCounts = new Map()
    const capacity = this.#bootstrap.kind === 'ready' ? Math.max(0, this.#refLimit() - this.#refItems.length) : 0
    const entries = this.#admitFileSources(files, rejected, capacity)
    if (entries.length === 0) {
      if (rejected.size > 0) {
        this.#refLastResult = { addedCount: 0, rejected: refGroupsOf(rejected) }
        this.#commit()
      }
      return
    }
    // 按调用顺序插入 reading 占位：用户顺序在此冻结，异步只填充投影。
    this.#setRefItems(current => [...current, ...entries.map(readingFileItemOf)])
    this.#commit()
    void this.#runRefFileBatch(entries, seq, rejected)
  }

  /**
   * 本机文件的同步准入（参考条与提示词拖入共用的同一管线）：预检 MIME / 空
   * 文件 / 单张字节、按传入余量收敛容量；拒绝逐原因计入 {@linkcode rejected}
   * （调用方聚合播报），接受项当场登记内存来源并返回批条目（占位插入与 commit
   * 由调用方统一执行）。
   * @param files - the files to admit, in user order.
   * @param rejected - the rejection counter shared with the caller.
   * @param capacity - the remaining reference capacity at call time.
   * @returns the admitted batch entries.
   */
  #admitFileSources(files: readonly File[], rejected: RefRejectionCounts, capacity: number): RefBatchEntry[] {
    if (this.#bootstrap.kind !== 'ready') return []
    const accepted: File[] = []
    for (const file of files) {
      const precheck = classifyFileOf(file, this.#bootstrap.data.limits)
      if (precheck !== null) {
        rejected.set(precheck, (rejected.get(precheck) ?? 0) + 1)
        continue
      }
      if (accepted.length >= capacity) {
        rejected.set('over_limit', (rejected.get('over_limit') ?? 0) + 1)
        continue
      }
      accepted.push(file)
    }
    return accepted.map(file => {
      const key = `file-${String(this.#refNextKey++)}`
      this.#refSources.set(key, { kind: 'file', file })
      return { key, source: { kind: 'file', file } }
    })
  }

  /**
   * 提示词拖入的入库裁决（见动作面 JSDoc）：三来源按输入顺序逐项裁决——图库
   * 作品已在草稿即复用既有 key（满员仍复用）；本机文件与图库新增共享同一容
   * 量池；`draft` key 只核对在册。占位按输入顺序统一插入、同步拒绝聚合一次
   * 播报后 commit；本机文件批沿用同一批处理（异步拒绝随占位移除联动修剪标
   * 签段，见 {@linkcode #rejectRefEntry}）。
   */
  #addReferencesForPromptDrop(sources: readonly CreativePromptDropSource[]): CreativePromptDropResult {
    const seq = this.#seq.current
    if (this.#bootstrap.kind !== 'ready') {
      return { keys: sources.map(() => null), items: this.#refItems }
    }
    const rejected: RefRejectionCounts = new Map()
    const keys: (string | null)[] = []
    const entries: RefBatchEntry[] = []
    const fileEntries: RefBatchEntry[] = []
    const galleryEntries: RefBatchEntry[] = []
    let capacity = Math.max(0, this.#refLimit() - this.#refItems.length)
    for (const source of sources) {
      if (source.kind === 'draft') {
        // 外来伪造的 key 不在册即拒绝（返回 null，无标签、无播报）。
        keys.push(this.#refItems.some(item => item.key === source.key) ? source.key : null)
        continue
      }
      if (source.kind === 'gallery') {
        const existing = this.#refItems.find(item => item.kind === 'gallery' && item.assetId === source.assetId)
        if (existing !== undefined) {
          keys.push(existing.key)
          continue
        }
        if (capacity <= 0) {
          rejected.set('over_limit', (rejected.get('over_limit') ?? 0) + 1)
          keys.push(null)
          continue
        }
        capacity -= 1
        const key = `gallery:${source.assetId}`
        this.#refSources.set(key, { kind: 'gallery', assetId: source.assetId })
        const entry: RefBatchEntry = { key, source: { kind: 'gallery', assetId: source.assetId } }
        entries.push(entry)
        galleryEntries.push(entry)
        keys.push(key)
        continue
      }
      const [entry] = this.#admitFileSources([source.file], rejected, Number.POSITIVE_INFINITY)
      if (entry === undefined) {
        keys.push(null)
        continue
      }
      entries.push(entry)
      fileEntries.push(entry)
      // 占位无条件入册（本批可能命中内容重复而复用）：最终容量在批处理摘要
      // 裁决——重复复用不占位、新文件超限届时拒绝并修剪标签。
      keys.push(entry.key)
    }
    if (entries.length > 0) {
      this.#setRefItems(current => [
        ...current,
        ...entries.map(entry => entry.source.kind === 'file' ? readingFileItemOf(entry) : readyGalleryItemOf(entry)),
      ])
      // 稳定图库 key 使重选 / 重拖同一作品复活既有标签：拍平文本按当前序列重算。
      this.#refreshPromptFlat()
      this.#commit()
    }
    if (rejected.size > 0 && fileEntries.length === 0) {
      // 无本机文件批承接播报时（纯图库 / 纯 draft），同步拒绝在此一次播报。
      this.#refLastResult = { addedCount: galleryEntries.length, rejected: refGroupsOf(rejected) }
      this.#commit()
    }
    if (fileEntries.length > 0) {
      void this.#runRefFileBatch(fileEntries, seq, rejected, galleryEntries.length)
    }
    for (const entry of galleryEntries) {
      void this.#loadRefGalleryThumb(entry, seq)
    }
    return { keys, items: this.#refItems }
  }

  /**
   * 一批本机文件的完整处理（顺序读摘要 → 按内容裁决复用 / 去重 / 延迟容量 →
   * 有界并发安全预处理；聚合一 次播报）。{@linkcode extraAddedCount} 是与本批
   * 同一调用中已入册的非文件项数（提示词拖入的图库引用），随本批就绪数合并
   * 进播报结果。重复判定命中在册项（含本批先前幸存者）时占位项移除、标签改
   * 绑到既有项——提示词重拖同一文件复用原编号，不重复添加、不播报；参考条
   * 路径无标签，改绑零变化（拒绝语义不变）。提示词拖入的占位不受同步容量限
   * 制（占位可能命中复用）：新文件的最终容量在本批摘要后裁决，超限占位移除
   * 并按 over_limit 播报。
   */
  async #runRefFileBatch(entries: readonly RefBatchEntry[], seq: number, precheckRejected: RefRejectionCounts, extraAddedCount = 0): Promise<void> {
    const digests: (string | null)[] = []
    for (const entry of entries) {
      digests.push(await digestOfRefFile(entry.source))
    }
    if (this.#seq.current !== seq) return
    // 摘要 → 既有项映射（在册就绪文件项 + 本批先前幸存者）：复用与去重的同
    // 一判定源，一律按内容摘要匹配（与文件名无关）。
    const owners = new Map<string, string>()
    for (const item of this.#refItems) {
      const digest = this.#refDigests.get(item.key)
      if (item.kind === 'file' && digest !== undefined && !owners.has(digest)) owners.set(digest, item.key)
    }
    const failures: RefRejectionCounts = new Map()
    const survivors: RefBatchEntry[] = []
    // 最终容量（提示词拖入占位可能超员，本批新文件按先后裁决；参考条路径同
    // 步容量已保证充裕，此处恒有余量）。
    let capacity = Math.max(0, this.#refLimit() - (this.#refItems.length - entries.length))
    for (const [index, entry] of entries.entries()) {
      const digest = digests[index]
      if (digest === null || digest === undefined) {
        this.#rejectRefEntry(entry, 'undecodable', failures)
        continue
      }
      const owner = owners.get(digest)
      if (owner !== undefined) {
        // 内容已在册（或本批先前幸存）：占位移除、标签改绑原项编号。
        this.#rebindPromptTagOf(entry.key, owner)
        continue
      }
      if (capacity <= 0) {
        this.#rejectRefEntry(entry, 'over_limit', failures)
        continue
      }
      capacity -= 1
      owners.set(digest, entry.key)
      this.#refDigests.set(entry.key, digest)
      survivors.push(entry)
    }
    let addedCount = 0
    // 幸存项按有界窗口做安全预处理与解码测量（用户顺序由插入顺序冻结）。
    const outcomes = await mapBounded(survivors, REF_PREPROCESS_CONCURRENCY, entry => this.#settleRefDecode(entry, seq), {
      shouldContinue: () => this.#seq.current === seq,
      isActive: entry => this.#refItems.some(item => item.key === entry.key),
    })
    for (const outcome of outcomes) {
      if (outcome === 'ready') addedCount += 1
      else if (outcome !== undefined && outcome !== 'late') failures.set(outcome, (failures.get(outcome) ?? 0) + 1)
    }
    if (this.#seq.current !== seq) return
    const merged: RefRejectionCounts = new Map(failures)
    for (const [code, count] of precheckRejected) merged.set(code, (merged.get(code) ?? 0) + count)
    if (addedCount + extraAddedCount === 0 && merged.size === 0) {
      // 纯复用批次（无新增、无拒绝）：占位折叠已改内存投影，仍需重建快照广播。
      this.#commit()
      return
    }
    this.#refLastResult = { addedCount: addedCount + extraAddedCount, rejected: refGroupsOf(merged) }
    this.#commit()
  }

  /** 预处理一条幸存项并落地投影：`ready` 就绪、`late` 代次失效、其余为失败码。 */
  async #settleRefDecode(entry: RefBatchEntry, seq: number): Promise<'ready' | 'late' | ReferenceAddResult['rejected'][number]['code']> {
    const source = entry.source
    if (source.kind !== 'file') return 'late'
    if (this.#bootstrap.kind !== 'ready') return 'late'
    let prepared: PreparedImage
    try {
      prepared = await this.#prepare(source.file, preprocessLimitsOf(this.#bootstrap.data.limits))
    } catch (error: unknown) {
      // 取消/代次过期的失败不播报：先核对代次与项在册（用户已移除的项不计数、
      // 不再移除一次），再按稳定码拒绝并聚合。
      if (this.#seq.current !== seq) return 'late'
      if (!this.#refItems.some(item => item.key === entry.key)) return 'late'
      if (error instanceof PreprocessError) {
        const code = rejectCodeOfPreprocess(error.code)
        this.#rejectRefEntry(entry, code, new Map())
        this.#commit()
        return code
      }
      this.#rejectRefEntry(entry, 'undecodable', new Map())
      this.#commit()
      return 'undecodable'
    }
    if (this.#seq.current !== seq) return 'late'
    // 先核对代次与项存在，再登记产物与创建对象 URL：迟到回调不产生任何资源。
    if (!this.#refItems.some(item => item.key === entry.key)) return 'late'
    const previewUrl = this.#createRefPreviewUrl(prepared.blob)
    // 产物挂来源：提交只编码 prepared.blob，实际缩放项声明原图摘要。
    this.#refSources.set(entry.key, { ...source, prepared })
    this.#setRefItems(current => current.map(item => item.key === entry.key
      ? {
          ...item,
          phase: 'ready',
          previewUrl,
          width: prepared.width,
          height: prepared.height,
          hasAlpha: prepared.hasAlpha,
          bytes: prepared.blob.size,
        }
      : item))
    // 读取中标签的拍平投影在就绪点重算（reading 拍空串 → 『[图片N]』）：
    // 提示词可提交性与显示在落定后立即一致。
    this.#refreshPromptFlat()
    this.#commit()
    return 'ready'
  }

  #addGalleryReferences(assetIds: readonly CreativeAssetId[]): void {
    const seq = this.#seq.current
    const rejected: RefRejectionCounts = new Map()
    if (this.#bootstrap.kind !== 'ready') return
    const maxReferences = this.#refLimit()
    const existing = new Set(this.#refItems.filter(item => item.kind === 'gallery').map(item => item.assetId))
    let capacity = Math.max(0, maxReferences - this.#refItems.length)
    const accepted: CreativeAssetId[] = []
    for (const assetId of assetIds) {
      if (existing.has(assetId)) {
        rejected.set('duplicate', (rejected.get('duplicate') ?? 0) + 1)
        continue
      }
      if (capacity <= 0) {
        rejected.set('over_limit', (rejected.get('over_limit') ?? 0) + 1)
        continue
      }
      capacity -= 1
      existing.add(assetId)
      accepted.push(assetId)
    }
    if (rejected.size > 0) {
      this.#refLastResult = { addedCount: accepted.length, rejected: refGroupsOf(rejected) }
    }
    if (accepted.length === 0) {
      this.#commit()
      return
    }
    // 登记即就绪（提交只送 assetId）；缩略图异步补预览，失败不影响提交。
    const entries: RefBatchEntry[] = accepted.map(assetId => {
      const key = `gallery:${assetId}`
      this.#refSources.set(key, { kind: 'gallery', assetId })
      return { key, source: { kind: 'gallery', assetId } }
    })
    this.#setRefItems(current => [...current, ...entries.map(readyGalleryItemOf)])
    // 稳定 key（gallery:assetId）使重选同一作品复活既有标签：拍平文本按当
    // 前序列立即重算，显示与发送保持一致（选回不同作品则旧标签继续失效阻断）。
    this.#refreshPromptFlat()
    this.#commit()
    for (const entry of entries) {
      void this.#loadRefGalleryThumb(entry, seq)
    }
  }

  #removeReference(key: string): void {
    const target = this.#refItems.find(item => item.key === key)
    if (target === undefined) return
    this.#releaseRefItem(target)
    this.#setRefItems(current => current.filter(item => item.key !== key))
    // 引用该key的标签随之失效、其后标签编号位移：拍平文本同步重算。
    this.#refreshPromptFlat()
    this.#commit()
  }

  #moveReference(key: string, direction: -1 | 1): void {
    const current = this.#refItems
    const index = current.findIndex(item => item.key === key)
    const target = index + direction
    if (index < 0 || target < 0 || target >= current.length) return
    const next = [...current]
    const moved = next[index]
    if (moved === undefined) return
    next.splice(index, 1)
    next.splice(target, 0, moved)
    this.#refItems = next
    // 位移改变相关标签的编号：拍平文本同步重算。
    this.#refreshPromptFlat()
    this.#commit()
  }

  /** 图库删除联动：被引用作品的项转失败并阻止提交（§1.5）。 */
  #markGalleryReferenceDeleted(assetId: CreativeAssetId): void {
    const target = this.#refItems.find(item => item.kind === 'gallery' && item.assetId === assetId)
    if (target === undefined || target.phase !== 'ready') return
    if (target.previewUrl !== null) this.#revokeRefPreviewUrl(target.previewUrl)
    this.#setRefItems(current => current.map(item => item.key === target.key
      ? { ...item, phase: 'failed', previewUrl: null, thumbState: 'none', errorCode: 'gallery_missing' }
      : item))
    // 引用该作品的标签随之失效：拍平文本同步重算。
    this.#refreshPromptFlat()
    this.#commit()
  }

  // -- 提交与跟踪 ---------------------------------------------------------------

  /** 本机跟踪是否完成：远端活动未完成；`settled` 后仍要等保存落定。 */
  #isTrackingComplete(run: CreativeRun): boolean {
    if (run.phase === 'submitting' || run.phase === 'tracking') return false
    if (run.phase === 'rejected' || run.phase === 'submissionUnknown') return true
    return !run.slots.some(slot => slot.remote === 'succeeded' && (slot.save === 'none' || slot.save === 'fetching'))
  }

  #pollRun(runId: CreativeRunId, seq: number): void {
    void (async () => {
      try {
        const run = await fetchCreativeRun(runId)
        if (this.#seq.current !== seq) return
        this.#submitState = { kind: 'run', run: sanitizeRun(run, this.#deletedSlots, this.#deletedAssets) }
        this.#commit()
        if (this.#isTrackingComplete(run)) {
          this.#reloadRecent()
          return
        }
      } catch {
        // 单次查询失败不断言远端结果：保留原相位，按预算继续短轮询（Host 侧
        // 有查询预算并会进入 paused；页面在 paused 给重新查询入口）。
        if (this.#seq.current !== seq) return
      }
      if (this.#seq.current !== seq) return
      this.#pollTimer = setTimeout(() => { this.#pollRun(runId, seq) }, this.#pollIntervalMs)
    })()
  }

  /** 创建响应丢失后的本机核查：查到即恢复跟踪；核查失败进 `unverified`。
   * 冻结快照随核查透传，保持提交状态各受理前相位快照连续。 */
  #verifyOutcome(intentId: CreativeIntentId, seq: number, snapshot: CreativeIntentSnapshot): void {
    this.#submitState = { kind: 'verifying', intentId, snapshot }
    this.#commit()
    const runId = runIdFromIntentId(intentId)
    void fetchCreativeRun(runId).then(
      run => {
        if (this.#seq.current !== seq) return
        this.#submitState = { kind: 'run', run: sanitizeRun(run, this.#deletedSlots, this.#deletedAssets) }
        this.#commit()
        this.#reloadRecent()
        if (!this.#isTrackingComplete(run)) {
          this.#pollTimer = setTimeout(() => { this.#pollRun(runId, seq) }, this.#pollIntervalMs)
        }
      },
      error => {
        if (this.#seq.current !== seq) return
        this.#submitState = { kind: 'unverified', intentId, snapshot, failure: failureOf(error) }
        this.#commit()
      },
    )
  }

  #submitDraft(): void {
    if (this.#bootstrap.kind !== 'ready' || this.#draft === null) return
    // 单意图守卫：在途（pending/verifying）、结果未确认（unverified，先核实）
    // 与未完成的 run 都不接受重复生成（§1.3.3）；参考草稿未就绪同样拒绝。
    if (this.#isSubmitBlocked()) return
    // 提交瞬间按当前参考草稿重新拍平（守卫通过时全部就绪：列表序即发送序），
    // 不只信缓存的拍平缓存——显示与发送在提交点严格同源。
    const prompt = this.#flattenPromptOf(this.#draft.promptSegments).trim()
    if (prompt === '' || [...prompt].length > this.#bootstrap.data.limits.promptMaxCodepoints) return
    const model = modelOptionOf(this.#bootstrap.data, this.#draft.modelId)
    if (model === undefined || !this.#bootstrap.data.limits.creationEnabled) return
    const draft = this.#draft
    const snapshot: CreativeIntentSnapshot = {
      prompt,
      modelId: draft.modelId,
      ratio: draft.ratio,
      resolution: draft.resolution,
      // 模型级上限兜底钳制（表单与切模型收敛之上再复核；GPT 恒 1 张）。
      count: Math.min(draft.count, model.maxCount) as CreativeSlotCount,
      format: draft.format,
      background: draft.background,
      optimize: draft.optimize,
    }
    this.#submitSnapshot(snapshot, model)
  }

  /**
   * 新建生成的阻断原因（提交守卫与入口禁用判定的同一状态源）：在途（pending/
   * verifying）、结果未确认（unverified，先核实）、未完成跟踪的 run、参考
   * 解析中、参考含失败项、参考张数超过当前模型上限（明确阻断，绝不静默截
   * 断——由用户移除），或提示词存在失效参考标签（所引参考被移除 / 清空或
   * 图库作品已删——必须删除失效标签或重新插入，绝不悄悄改指）。返回 `null`
   * 表示可提交。
   */
  #submitBlockReasonOf(): CreativeSubmitBlockReason | null {
    if (this.#submitState.kind === 'pending' || this.#submitState.kind === 'verifying') return 'inFlight'
    if (this.#submitState.kind === 'unverified') return 'unverified'
    if (this.#submitState.kind === 'run' && !this.#isTrackingComplete(this.#submitState.run)) return 'tracking'
    if (this.#refItems.some(item => item.phase === 'reading')) return 'refsReading'
    if (this.#refItems.some(item => item.phase === 'failed')) return 'refsFailed'
    if (this.#refItems.length > this.#refLimit()) return 'refsOverLimit'
    if (this.#draft !== null && this.#draft.promptSegments.some(
      segment => segment.kind === 'refTag' && !this.#isRefTagLive(segment.refKey),
    )) return 'stalePromptRefs'
    return null
  }

  /** 提交守卫：阻断原因非空即拒绝新意图（入口按钮同源禁用，此处兜底复核）。 */
  #isSubmitBlocked(): boolean {
    return this.#submitBlockReasonOf() !== null
  }

  /**
   * 按既有 run 的提示词与参数新建一次 1 张生成（U04：新意图、新键、新额度；
   * 原批次不改写）。参考图带上当前草稿的就绪参考（调用前由确认层核对：原批
   * 有参考而草稿无就绪项时走回填路径，不隐式切成文生图）。
   */
  #regenerateOne(run: CreativeRun): void {
    if (this.#bootstrap.kind !== 'ready') return
    if (this.#isSubmitBlocked()) return
    const model = modelOptionOf(this.#bootstrap.data, run.settings.model)
    if (model === undefined || !this.#bootstrap.data.limits.creationEnabled) return
    const ratio = run.settings.ratio !== null && RATIOS.includes(run.settings.ratio as CreativeRatio)
      ? (run.settings.ratio as CreativeRatio)
      : null
    const snapshot: CreativeIntentSnapshot = {
      prompt: run.prompt,
      modelId: model.modelId,
      ratio,
      resolution: model.sizeTiers.includes(run.settings.resolution)
        ? run.settings.resolution
        : model.sizeTiers[0] ?? this.#bootstrap.data.defaults.resolution,
      count: 1,
      format: model.outputFormats.includes(run.settings.outputFormat)
        ? run.settings.outputFormat
        : model.defaultOutputFormat,
      background: model.backgrounds.includes(run.settings.background)
        ? run.settings.background
        : model.defaultBackground,
      optimize: model.optimizeModes.includes(run.settings.optimizeMode)
        ? run.settings.optimizeMode
        : model.defaultOptimizeMode,
    }
    this.#submitSnapshot(snapshot, model)
  }

  /** 草稿是否含异于上次提交的未保存编辑（覆盖确认判定；§1.3.6）。 */
  #isDraftDirty(): boolean {
    if (this.#draft === null) return false
    const draft = this.#draft
    const referenceCount = this.#refItems.length
    const last = this.#lastSubmitted
    if (last === null) return draft.prompt.trim() !== '' || referenceCount > 0
    return draft.prompt.trim() !== last.prompt
      || draft.modelId !== last.modelId
      || draft.ratio !== last.ratio
      || draft.resolution !== last.resolution
      || draft.count !== last.count
      || draft.format !== last.format
      || draft.background !== last.background
      || draft.optimize !== last.optimize
      || referenceCount !== last.referenceCount
  }

  /** 受理一次冻结快照（唯一提交管线）：此刻冻结参考列表（顺序与集合）并组
   * 装有序 references、发一次 create、受理后进入轮询并在成功时记录 dirty 判
   * 定基准。组装期间参考草稿仍可编辑——提示词拍平文本与发送序号按提交时刻
   * 冻结，不随后续变动漂移。 */
  #submitSnapshot(snapshot: CreativeIntentSnapshot, model: CreativeModelOption): void {
    const intentId = newCreativeIntentId()
    const seq = this.#seq.current + 1
    this.#seq.current = seq
    this.#submitState = { kind: 'pending', snapshot }
    this.#commit()
    // 点击时冻结参数快照与参考列表投影；此刻才把参考草稿编码为有序
    // references（§1.4 提交才转 dataUri）——编码读取的是冻结项，间隙内的
    // 重排 / 追加不改变本批顺序与拍平编号。组装失败是本地状态异常（入口守
    // 卫已挡）：按内部错误落态。
    const frozenItems = [...this.#refItems]
    void referenceArgsOf(frozenItems, this.#refSources).then(
      references => {
        if (this.#seq.current !== seq) return
        // 冻结项在编码期间被移除（删除 / 异步失败清理）：已冻结的提示词编
        // 号会指向不存在的参考，意图尚未发出——回到空闲，等待再次发起。
        if (frozenItems.some(item => !this.#refItems.some(current => current.key === item.key))) {
          this.#submitState = { kind: 'idle' }
          this.#commit()
          return
        }
        const input = creativeInputOf(intentId, snapshot, model, references)
        void submitCreativeSnapshot(input).then(
          outcome => {
            if (this.#seq.current !== seq) return
            this.#submitState = { kind: 'run', run: sanitizeRun(outcome.run, this.#deletedSlots, this.#deletedAssets) }
            this.#lastSubmitted = {
              prompt: snapshot.prompt,
              modelId: snapshot.modelId,
              ratio: snapshot.ratio,
              resolution: snapshot.resolution,
              count: snapshot.count,
              format: snapshot.format,
              background: snapshot.background,
              optimize: snapshot.optimize,
              referenceCount: references.length,
            }
            this.#commit()
            this.#reloadRecent()
            if (!this.#isTrackingComplete(outcome.run)) {
              this.#pollTimer = setTimeout(() => { this.#pollRun(outcome.run.runId, seq) }, this.#pollIntervalMs)
            }
          },
          error => {
            if (this.#seq.current !== seq) return
            const failure = failureOf(error)
            // 传输失败（超时/断网/非 JSON）与成功载荷协议破坏都不判负：请求已
            // 发出而受理状态不明，按同一意图核查本机登记；其余稳定失败码是
            // Host 响应已明确到达的前置拒绝（零写入），可修正后按新意图重提。
            if (failure.code === 'host_unreachable' || failure.code === 'creative_protocol_invalid') {
              this.#verifyOutcome(intentId, seq, snapshot)
              return
            }
            this.#submitState = { kind: 'failed', failure }
            this.#commit()
          },
        )
      },
      () => {
        if (this.#seq.current !== seq) return
        this.#submitState = { kind: 'failed', failure: { code: 'internal_error', detail: undefined } }
        this.#commit()
      },
    )
  }

  #verify(): void {
    if (this.#submitState.kind !== 'unverified') return
    const seq = this.#seq.current + 1
    this.#seq.current = seq
    this.#verifyOutcome(this.#submitState.intentId, seq, this.#submitState.snapshot)
  }

  #resumeQuery(): void {
    if (this.#submitState.kind !== 'run') return
    if (this.#submitState.run.phase !== 'paused') return
    const runId = this.#submitState.run.runId
    const seq = this.#seq.current + 1
    this.#seq.current = seq
    void resumeCreativeQuery(runId).then(
      run => {
        if (this.#seq.current !== seq) return
        this.#submitState = { kind: 'run', run: sanitizeRun(run, this.#deletedSlots, this.#deletedAssets) }
        this.#commit()
        if (!this.#isTrackingComplete(run)) {
          this.#pollTimer = setTimeout(() => { this.#pollRun(runId, seq) }, this.#pollIntervalMs)
        } else {
          this.#reloadRecent()
        }
      },
      // 恢复失败保留 paused 相位与入口，不打断页面。
      () => undefined,
    )
  }

  /**
   * 对保存失败槽重试取回同一产物（§1.5：无新费用，同槽单飞）。当前 run 的
   * 槽位状态在 store 内核对；其他批次（历史预览）的槽位状态由页面投影核对
   * （入口只对保存失败槽渲染），store 只承诺同一 `runId:index` 的既有产物
   * 单飞取回——不新建意图、不改写其他槽。当前 run 命中时把重试结果合并进
   * 跟踪投影；未命中时仅出列在途标记，历史投影由页面按完成联动刷新。
   *
   * 在途标记按归属令牌出列：每次发起取新令牌登记，finally 只移除自己令牌
   * 的标记——换人清空后同一员工对同一槽的新请求不被旧代次的迟到响应移除
   * 标记（旧令牌不匹配即不动）；代次失效但无新请求时本令牌仍匹配，槽位不
   * 被在途标记永久锁死。
   */
  async #retrySave(runId: CreativeRunId, index: number): Promise<void> {
    const slotKey = `${runId}:${String(index)}`
    if (this.#retrySavePending.has(slotKey)) return
    if (this.#submitState.kind === 'run' && this.#submitState.run.runId === runId) {
      const slot = this.#submitState.run.slots.find(candidate => candidate.index === index)
      if (slot === undefined || slot.remote !== 'succeeded' || slot.save !== 'failed') return
    }
    const seq = this.#seq.current
    const token = this.#retrySaveToken + 1
    this.#retrySaveToken = token
    this.#retrySavePending = new Map(this.#retrySavePending)
    this.#retrySavePending.set(slotKey, token)
    this.#commit()
    try {
      let retried: CreativeRunSlot
      try {
        retried = await retryCreativeSave(runId, index)
      } catch (_saveUnavailable: unknown) {
        // 保存失败保留原槽位与重试入口，仍由外层 finally 清理本次令牌。
        return
      }
      if (this.#seq.current !== seq) return
      if (this.#submitState.kind === 'run' && this.#submitState.run.runId === runId) {
        this.#submitState = { kind: 'run', run: mergeSlot(this.#submitState.run, retried) }
        this.#commit()
      }
    } finally {
      // 令牌匹配才出列：迟到旧响应的令牌已被同槽新请求的令牌取代时不动；
      // 换员工的整集清空先行（Map 已空，get 为 undefined 不匹配）。
      if (this.#retrySavePending.get(slotKey) === token) {
        this.#retrySavePending = new Map(this.#retrySavePending)
        this.#retrySavePending.delete(slotKey)
        this.#commit()
      }
    }
  }
}

/** 把重试后的槽位合并回 run 投影（槽位键是 `index`；其余槽不动）。 */
function mergeSlot(run: CreativeRun, slot: CreativeRunSlot): CreativeRun {
  return { ...run, slots: run.slots.map(candidate => candidate.index === slot.index ? slot : candidate) }
}

/**
 * run 快照落地前的净化：本面板登记过删除的槽位（按槽位键或作品 ID 命中）
 * 强制保持已删除投影（save `deleted`、`assetId` 清空）——删除完成后到达的
 * 旧轮询/恢复/历史快照不得复活已删卡（U12）。登记外的槽位原样保留，引用
 * 不变时返回原 run。
 * @param run - the freshly fetched run projection.
 * @param deletedSlots - locally recorded deleted slot keys (`runId:index`).
 * @param deletedAssets - locally recorded deleted asset ids (any batch).
 * @returns the sanitized projection (same reference when nothing changed).
 */
export function sanitizeRun(
  run: CreativeRun,
  deletedSlots: ReadonlySet<string>,
  deletedAssets: ReadonlySet<CreativeAssetId>,
): CreativeRun {
  let changed = false
  const slots = run.slots.map(slot => {
    const deleted = deletedSlots.has(`${run.runId}:${String(slot.index)}`)
      || (slot.assetId !== null && deletedAssets.has(slot.assetId))
    if (!deleted) return slot
    if (slot.save === 'deleted' && slot.assetId === null) return slot
    changed = true
    return { ...slot, save: 'deleted' as const, assetId: null }
  })
  return changed ? { ...run, slots } : run
}

/** 由 bootstrap 默认值构造 F 首屏草稿（数量恒 1；比例自动）。 */
function creativeDraftOf(data: CreativeBootstrap): CreativeDraft {
  const model = modelOptionOf(data, data.defaults.modelId)
  return {
    prompt: '',
    promptSegments: [],
    modelId: data.defaults.modelId,
    ratio: data.defaults.ratio,
    resolution: data.defaults.resolution,
    count: data.defaults.count,
    format: model?.defaultOutputFormat ?? 'png',
    background: model?.defaultBackground ?? 'auto',
    optimize: model?.defaultOptimizeMode ?? 'standard',
    advancedOpen: false,
  }
}

/** 按模型 ID 读取档案；缺失（bootstrap 后目录变化）返回 `undefined`。 */
function modelOptionOf(data: CreativeBootstrap, modelId: string): CreativeModelOption | undefined {
  return data.models.find(model => model.modelId === modelId)
}
