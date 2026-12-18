/**
 * 本机图库管理门面（W5 图库管理单元）：一个员工根一个实例，持有
 * {@linkcode CreativeGalleryStore} 并在其持久化原语之上落实图库读取面与删除协
 * 调——列表按 keyset 游标分页（游标携带排序元组与过滤指纹，错筛选或损坏游标
 * 明确拒绝，绝不静默重置）、详情只投影作品摘要加提示词与可复用参数、收藏是
 * 同项串行的目标值写入、读取走受控租约（句柄由内部 ID 与受控根派生路径打开，
 * `O_NOFOLLOW` 拒绝符号链接、fd stat 只服务普通文件，`bytes` 投影当前变体实
 * 际文件大小；删除在锁外等活跃租约真实释放，释放失败不静默）、删除按实施单
 * §3.6 顺序执行：意图先持久化（`beginDelete` 标 `deleting` 并登记
 * `DeleteIntent`）→ 等句柄真实释放 → 删原图与缩略图（已登记删除下的 `ENOENT`
 * 按已删处理）→ `completeDelete` 原子移除记录 → 空历史收敛；任一文件删除失
 * 败保留 `deleting` 与删除意图（可重试），绝不假报成功。
 * {@linkcode CreativeGallery.recover} 组合 store 的文件侧恢复与缺件扫描（只在
 * 场的普通文件算在场；原图缺失不可修复也不冒充，缩略图缺失经注入的重建缝补
 * 齐），{@linkcode CreativeGallery.resumePendingDeletes} 落实重启先续删。与保
 * 存/解码单元的接合面最小且显式：store 原语直接暴露给保存管线，缩略图重建与
 * 本单元的敏感操作复核（员工与代次的最终裁决）都是注入缝。
 * 本模块不发网络请求、不下载、不解码图片。
 * @module
 */
import { constants } from 'node:fs'
import { lstat, open, rm } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import type { Stats } from 'node:fs'
import { runInRootQueue } from '@yootun/dsh-workbench-host-kit'
import { CreativeStoreError, ioErrorDetails } from './errors.ts'
import { isAssetId, parseAssetId, type AssetId, type RunId } from './ids.ts'
import { CREATIVE_IMAGE_MODELS } from './catalog.ts'
import type { GalleryAsset, GalleryRun, RunSettings, RunSlot } from './model.ts'
import { employeeRootLayout, type EmployeeRootLayout, type OriginalExtension } from './partition.ts'
import { openCreativeGalleryStore, type CreativeGalleryStore, type GalleryRecoveryReport } from './store.ts'

// ---------------------------------------------------------------------------
// 稳定错误投影。
// ---------------------------------------------------------------------------

/** Stable machine codes the gallery face projects; the route layer localizes from these. */
export type CreativeGalleryErrorCode =
  /** 作品未知（含已删除后的再查询）：一律不泄露存在性。 */
  | 'CREATIVE_ASSET_NOT_FOUND'
  /** 删除已登记：拒绝新的读取、收藏与下载；等待重试或续删收敛。 */
  | 'CREATIVE_DELETE_PENDING'
  /** 已登记作品的磁盘文件缺失（原图或缩略图），可诊断、缩略图可重建。 */
  | 'CREATIVE_ASSET_FILE_MISSING'
  /** 文件删除未完成（索引停在 deleting，保留删除意图，可重试）。 */
  | 'CREATIVE_DELETE_FAILED'
  /** 入参越界（分页、游标、变体、确认标志）或装配配置非法。 */
  | 'CREATIVE_GALLERY_INVALID'
  /** 实例已关闭：拒绝包括读取在内的一切操作。 */
  | 'CREATIVE_GALLERY_CLOSED'

/** Structured, non-sensitive fields a caller can act on without parsing the message. */
export interface CreativeGalleryErrorDetails {
  /** 与本错误关联的 assetId（非敏感关联号）。 */
  readonly assetId?: string
  /** 触发缺件的读取变体。 */
  readonly variant?: GalleryFileVariant
  /** 底层 errno 稳定字符串（如 `EACCES`）。 */
  readonly ioCode?: string
  /** 触发越界拒绝的上限值（页大小）。 */
  readonly limit?: number
}

/**
 * One projected gallery failure: a stable code plus structured details.
 * `name` 固定为类名；上层据此判断是否本域错误。
 */
export class CreativeGalleryError extends Error {
  /** Stable machine code; callers localize and branch from this, never from the message. */
  readonly code: CreativeGalleryErrorCode
  /** Structured, non-sensitive fields for callers and diagnostics. */
  readonly details: CreativeGalleryErrorDetails

  /**
   * @param code - stable projection code.
   * @param message - diagnostic text safe for logs (no prompts, image data or paths).
   * @param details - structured fields when applicable.
   */
  constructor(code: CreativeGalleryErrorCode, message: string, details: CreativeGalleryErrorDetails = {}) {
    super(message)
    this.name = 'CreativeGalleryError'
    this.code = code
    this.details = details
  }
}

function galleryError(code: CreativeGalleryErrorCode, message: string, details: CreativeGalleryErrorDetails = {}): CreativeGalleryError {
  return new CreativeGalleryError(code, message, details)
}

function invalid(message: string, details: CreativeGalleryErrorDetails = {}): CreativeGalleryError {
  return galleryError('CREATIVE_GALLERY_INVALID', message, details)
}

// ---------------------------------------------------------------------------
// 读取变体与页大小配置（§2.7：默认 24、最大 60，落实为可校验配置）。
// ---------------------------------------------------------------------------

/** 二进制读取变体：`thumb`/`original` 读对应文件，`download` 与 `original` 同源但附安全下载名。 */
export const GALLERY_FILE_VARIANTS = ['thumb', 'original', 'download'] as const
export type GalleryFileVariant = (typeof GALLERY_FILE_VARIANTS)[number]

/** 图库列表页大小配置（构造时校验；运行期不可变）。 */
export interface GalleryPageSizeConfig {
  readonly defaultPageSize: number
  readonly maxPageSize: number
}

/** 实施单 §2.7 的缺省页大小：默认 24、最大 60。 */
export const DEFAULT_GALLERY_PAGE_SIZE: GalleryPageSizeConfig = { defaultPageSize: 24, maxPageSize: 60 }

/** 图库筛选词的码点上限（筛选串不是提示词，不需要其 4000 上限）。 */
export const GALLERY_QUERY_MAX_CODEPOINTS = 200

/** dispose 等待活跃租约自行关闭的缺省预算（毫秒）；超时强制关闭并继续收尾。 */
const DEFAULT_CLOSE_TIMEOUT_MS = 5000

// ---------------------------------------------------------------------------
// 列表、详情与操作结果投影。
// ---------------------------------------------------------------------------

/** 一次图库列表请求（§2.7 `gallery` action 的服务端输入）。 */
export interface GalleryListQuery {
  /** 提示词子串筛选（大小写不敏感；空串与缺省为不过滤）。 */
  readonly query?: string
  /** 仅收藏项。 */
  readonly favoriteOnly?: boolean
  /** 上一页返回的游标；`null` 与缺省从头开始。 */
  readonly cursor?: string | null
  /** 本页条数；`null` 与缺省用配置默认值，越界拒绝。 */
  readonly limit?: number | null
}

const TITLE_MAX_CODEPOINTS = 80

/**
 * @param prompt - 生成作品时的提示词。
 * @returns 近史与图库共用的首个非空行标题，按码点截断。
 */
export function titleFromPrompt(prompt: string): string {
  const firstNonEmptyLine = prompt.split('\n').find((line) => line.trim() !== '') ?? ''
  const trimmed = firstNonEmptyLine.trim()
  const codePoints = [...trimmed]
  return codePoints.length <= TITLE_MAX_CODEPOINTS ? trimmed : codePoints.slice(0, TITLE_MAX_CODEPOINTS).join('')
}

/** 作品列表和详情共享的本机文件信息。 */
interface GalleryAssetInfo {
  readonly assetId: AssetId
  readonly runId: RunId
  readonly index: number
  readonly kind: 'image'
  readonly createdAt: string
  readonly mime: GalleryAsset['mime']
  readonly width: number
  readonly height: number
  readonly bytes: number
  readonly favorite: boolean
}

/** 图库封面的标题和生成时使用的模型显示名。 */
export interface GalleryListItem extends GalleryAssetInfo {
  readonly title: string
  readonly modelLabel: string
}

/** 一页作品摘要与下一页游标（无更多内容时游标为 `null`）。 */
export interface GalleryListPage {
  readonly items: readonly GalleryListItem[]
  readonly nextCursor: string | null
}

/** 作品详情：摘要之外附提示词与请求时的可复用参数；绝不含参考原图、签名 URL、密钥或磁盘路径。 */
export interface GalleryAssetDetail extends GalleryAssetInfo {
  readonly prompt: string
  readonly settings: RunSettings
}

/** {@linkcode CreativeGallery.setFavorite} 的返回（§2.7 `setFavorite`）。 */
export interface GalleryFavoriteResult {
  readonly assetId: AssetId
  readonly favorite: boolean
  readonly revision: number
}

/** {@linkcode CreativeGallery.deleteAsset} 的返回（§2.7 `deleteAsset`；删除完成后才返回）。 */
export interface GalleryDeleteResult {
  readonly assetId: AssetId
  readonly deleted: true
  readonly revision: number
}

// ---------------------------------------------------------------------------
// 读取租约。
// ---------------------------------------------------------------------------

/**
 * 一个活跃的受控读取：句柄在 {@linkcode CreativeGallery.openRead} 内按内部 ID
 * 与受控根派生路径打开，元数据是打开时刻的快照。调用方流式消费后必须
 * {@linkcode GalleryReadLease.close}；删除与卸载都会等待或强制关闭活跃租约。
 */
export interface GalleryReadLease {
  readonly assetId: AssetId
  readonly variant: GalleryFileVariant
  readonly mime: GalleryAsset['mime']
  /** 当前变体实际文件的字节数（打开时刻 fd stat 快照）：`thumb` 变体是缩略图大小，供 Content-Length。 */
  readonly bytes: number
  /** 原图的解码宽高（登记快照，与变体无关；缩略图的像素尺寸可能不同）。 */
  readonly width: number
  readonly height: number
  /** 收藏标记的打开时刻快照。 */
  readonly favorite: boolean
  /** `download` 变体附带的安全文件名（内部 ID 派生，不含路径与用户素材）。 */
  readonly downloadName: string
  /** 已打开的只读句柄（`O_NOFOLLOW`，只服务普通文件）；流式读取由调用方组织。 */
  readonly handle: FileHandle
  /**
   * 释放租约并关闭句柄；幂等。返回的 promise 在句柄真实释放后落定；释放失败
   * 以 `CreativeStoreError` 投影（`ioCode` 为底层 errno），不静默当成功。
   */
  close(): Promise<void>
}

// ---------------------------------------------------------------------------
// 恢复、续删与缩略图修复报告。
// ---------------------------------------------------------------------------

/** 员工根内已登记作品的磁盘缺件清单（deleting 槽不参与：其文件由删除协调处置）。 */
export interface GalleryMissingFiles {
  /** 原图缺失的作品：不可拿缩略图冒充，也不可自动修复，读取时明确报缺件。 */
  readonly missingOriginals: readonly AssetId[]
  /** 缩略图缺失的作品：可经注入的重建缝补齐。 */
  readonly missingThumbs: readonly AssetId[]
}

/** {@linkcode CreativeGallery.recover} 的组合报告：store 的文件侧恢复清单加缺件扫描。 */
export interface GalleryRecoveryOutcome extends GalleryMissingFiles {
  readonly storeReport: GalleryRecoveryReport
}

/** {@linkcode CreativeGallery.resumePendingDeletes} 的结果。 */
export interface GalleryResumeReport {
  /** 已完整收敛（文件与索引都已清除）的作品。 */
  readonly completed: readonly AssetId[]
  /** 本轮未能删除的作品：状态停在 deleting，可再次续删或删除重试。 */
  readonly failed: readonly { readonly assetId: AssetId; readonly ioCode: string | null }[]
}

/** {@linkcode CreativeGallery.repairThumbs} 的结果。 */
export interface GalleryThumbRepairReport {
  readonly repaired: readonly AssetId[]
  /** 重建失败的作品：缺失状态保留，可再次修复。 */
  readonly failed: readonly { readonly assetId: AssetId }[]
}

// ---------------------------------------------------------------------------
// 构造选项。
// ---------------------------------------------------------------------------

/** 敏感操作的注入复核点：读取、收藏与删除在动作前经过此缝，由上层裁决员工与代次。 */
export type GallerySensitiveOperation = 'read' | 'favorite' | 'delete'

/** gallery 组装选项；生产全部缺省，测试与装配按需注入。 */
export interface CreativeGalleryOptions {
  /** 带时区 ISO 时间戳来源（透传 store）；缺省系统时钟。 */
  readonly now?: () => string
  /** 页大小配置；缺省 {@linkcode DEFAULT_GALLERY_PAGE_SIZE}。 */
  readonly pageSize?: GalleryPageSizeConfig
  /** dispose 等待活跃租约的预算（毫秒，正整数）；超时强制关闭。 */
  readonly closeTimeoutMs?: number
  /**
   * 缩略图重建缝（文件解码/保存单元提供）：以已校验原图重建缩略图文件。
   * 未注入时 {@linkcode CreativeGallery.repairThumbs} 明确拒绝，不以轻量检测冒充重建。
   */
  readonly rebuildThumb?: (assetId: AssetId, ext: OriginalExtension) => Promise<void>
  /**
   * 敏感操作复核缝（route 层提供）：在读取、收藏与删除动作前调用；抛错即拒绝
   * 且零副作用。缺省为无复核（员工绑定由实例边界保证）。
   */
  readonly review?: (operation: GallerySensitiveOperation, assetId: AssetId) => Promise<void>
}

/** 一个员工的图库门面：读取面、收藏、删除协调、恢复与租约管理的唯一入口。 */
export interface CreativeGallery {
  /** 员工子根布局（路径构造入口；路径只由此派生，绝不经调用方提供）。 */
  readonly layout: EmployeeRootLayout
  /** 持有的存储实例：保存管线经此使用登记与提交原语（本单元不做保存）。 */
  readonly store: CreativeGalleryStore
  /** 列表分页（同步读取内存快照，纯计算；不加载任何图片字节）。 */
  list(query?: GalleryListQuery): GalleryListPage
  /** 作品详情；未知或已删作品一律不泄露存在性。 */
  assetDetail(assetId: AssetId): GalleryAssetDetail
  /**
   * 设置收藏目标值（非翻转）：同项串行、按进入顺序落定，旧响应不可能覆盖新值；
   * 同值不重写。删除中拒绝；未保存或未知作品不泄露存在性。
   */
  setFavorite(assetId: AssetId, favorite: boolean): Promise<GalleryFavoriteResult>
  /**
   * 删除一个作品（§3.6 顺序）：意图先持久化 → 锁外等活跃租约关闭 → 删原图与
   * 缩略图 → 原子移除记录 → 空历史收敛。`confirm` 必须显式 `true`；重复请求按
   * 未知作品收敛（不泄露存在性）；文件删除失败保留可重试状态并抛
   * `CREATIVE_DELETE_FAILED`，删除完成才返回。
   */
  deleteAsset(assetId: AssetId, input: { readonly confirm: boolean }): Promise<GalleryDeleteResult>
  /**
   * 打开一个受控读取租约：根队列内校验删除标记并登记（与索引写原子），锁外按
   * 派生路径打开只读句柄。缺件抛 `CREATIVE_ASSET_FILE_MISSING`（`thumb` 缺失
   * 不冒充 `original`）；删除中抛 `CREATIVE_DELETE_PENDING`。
   */
  openRead(assetId: AssetId, variant: GalleryFileVariant): Promise<GalleryReadLease>
  /**
   * 启动恢复：先跑 store 的文件侧恢复（staging 清理、孤儿隔离），再扫描已登记
   * 作品的缺件。不修改索引、不做调度；续删与修复由调用方按报告推进。
   */
  recover(): Promise<GalleryRecoveryOutcome>
  /**
   * 重启续删：对持久化的删除意图逐个完成文件删除与索引收敛（幂等，可重入）。
   * 逐件报告 completed/failed；失败的保留 deleting 状态供重试。
   */
  resumePendingDeletes(): Promise<GalleryResumeReport>
  /**
   * 修复缺失缩略图：对缺件扫描结果逐个调用注入的重建缝，重建后校验文件确实
   * 在场才算修复。未注入重建缝时明确拒绝；原图缺失不在修复范围。
   */
  repairThumbs(): Promise<GalleryThumbRepairReport>
  /**
   * 关闭本实例：同步停止接纳一切操作，等待活跃租约关闭（注入预算内自行关闭，
   * 超时强制关闭句柄），最后释放存储与单写者锁。幂等；并发调用共享同一次收尾。
   */
  dispose(): Promise<void>
}

/**
 * 打开一个员工的图库门面：员工子根由 employeeId 经稳定哈希派生（可改的账号
 * 与显示名绝不进路径），存储实例与跨进程单写者锁由 store 装配。构造配置非法
 * 或存储打开失败（含坏索引与锁互斥）时实例不存在。
 * @param stateDir - the state root directory（生产经 Config，测试经临时根）。
 * @param employeeId - the trusted employee id resolved by the strict access face.
 * @param options - clock, page size, close budget and injected seams.
 * @returns the opened gallery.
 */
export async function openCreativeGallery(stateDir: string, employeeId: string, options: CreativeGalleryOptions = {}): Promise<CreativeGallery> {
  const pageSize = resolvePageSizeConfig(options.pageSize)
  const closeTimeoutMs = resolveCloseTimeoutMs(options.closeTimeoutMs)
  const rebuildThumb = options.rebuildThumb
  const review = options.review
  const layout = employeeRootLayout(stateDir, employeeId)
  const store = await openCreativeGalleryStore(layout, options.now === undefined ? {} : { now: options.now })
  let closed = false
  /** dispose 的共享收尾；null 表示尚未请求关闭。 */
  let closing: Promise<void> | null = null

  function requireLive(): void {
    if (closed) throw galleryError('CREATIVE_GALLERY_CLOSED', 'the gallery is closed')
  }

  /** 队列任务起点的一致复核：关闭前入队、关闭后才开始的队列操作一律拒绝。 */
  function requireLiveInQueue(): void {
    if (closed) throw galleryError('CREATIVE_GALLERY_CLOSED', 'the gallery was closed before this queued operation began')
  }

  // -------------------------------------------------------------------------
  // 索引查找（内存快照上的纯函数；索引不变量已由 store 的严格解析保证）。
  // -------------------------------------------------------------------------

  function findAssetEntry(snapshot: ReturnType<CreativeGalleryStore['readIndex']>, assetId: AssetId): { asset: GalleryAsset; run: GalleryRun; slot: RunSlot } | undefined {
    const asset = snapshot.assets.find((candidate) => candidate.assetId === assetId)
    if (asset === undefined) return undefined
    const run = snapshot.runs.find((candidate) => candidate.runId === asset.runId)
    const slot = run?.slots[asset.index - 1]
    if (run === undefined || slot === undefined || slot.assetId !== assetId) return undefined
    return { asset, run, slot }
  }

  function extOf(mime: GalleryAsset['mime']): OriginalExtension {
    return mime === 'image/png' ? 'png' : 'jpeg'
  }

  /** 已登记作品的存储扩展名；记录意外缺席是内部不变量破坏，按 store 域错误停机。 */
  function extForAsset(assetId: AssetId): OriginalExtension {
    const found = findAssetEntry(store.readIndex(), assetId)
    if (found === undefined) {
      throw new CreativeStoreError('CREATIVE_STORE_STATE_INVALID', 'asset record vanished mid-operation', { assetId })
    }
    return extOf(found.asset.mime)
  }

  // -------------------------------------------------------------------------
  // 同项串行链：同一作品的收藏与删除按进入顺序执行，旧响应不可能覆盖新值。
  // -------------------------------------------------------------------------

  const assetChains = new Map<string, Promise<unknown>>()

  function enqueueAsset<T>(assetId: AssetId, task: () => Promise<T>): Promise<T> {
    const previous = assetChains.get(assetId)
    const next = (previous ?? Promise.resolve()).then(undefined, () => undefined).then(task)
    assetChains.set(assetId, next)
    return next
  }

  // -------------------------------------------------------------------------
  // 列表分页：keyset 游标（排序元组 + 过滤指纹），损坏或错筛选游标明确拒绝。
  // -------------------------------------------------------------------------

  /** 排序元组：createdAt 时刻优先，assetId 决胜（全序；跨时区比较按绝对时刻）。 */
  interface SortKey {
    readonly createdAt: string
    readonly assetId: AssetId
  }

  interface CursorFilterFingerprint {
    readonly query: string
    readonly favoriteOnly: boolean
  }

  interface CursorPayload {
    readonly v: 1
    readonly before: SortKey
    readonly filter: CursorFilterFingerprint
  }

  function keyOf(asset: GalleryAsset): SortKey {
    return { createdAt: asset.createdAt, assetId: asset.assetId }
  }

  /** `a` 是否排在 `b` 之后（更新或同刻键更大）——即 `a` 是否落入 `b` 的下一页。 */
  function keyOlderThan(a: SortKey, b: SortKey): boolean {
    const ta = Date.parse(a.createdAt)
    const tb = Date.parse(b.createdAt)
    if (ta !== tb) return ta < tb
    return a.assetId < b.assetId
  }

  function encodeCursor(payload: CursorPayload): string {
    return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
  }

  function decodeCursor(raw: string, fingerprint: CursorFilterFingerprint): SortKey {
    let payload: unknown
    try {
      payload = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'))
    } catch (_unreadable: unknown) {
      throw invalid('gallery cursor is malformed')
    }
    if (typeof payload !== 'object' || payload === null) throw invalid('gallery cursor is malformed')
    const record = payload as Record<string, unknown>
    const before = record['before']
    const filter = record['filter']
    if (record['v'] !== 1 || typeof before !== 'object' || before === null || typeof filter !== 'object' || filter === null) {
      throw invalid('gallery cursor is malformed')
    }
    const beforeRecord = before as Record<string, unknown>
    const filterRecord = filter as Record<string, unknown>
    const createdAt = beforeRecord['createdAt']
    const assetId = beforeRecord['assetId']
    if (typeof createdAt !== 'string' || !Number.isFinite(Date.parse(createdAt))) {
      throw invalid('gallery cursor sort key is malformed')
    }
    if (typeof assetId !== 'string' || !isAssetId(assetId)) {
      throw invalid('gallery cursor sort key is malformed')
    }
    if (filterRecord['query'] !== fingerprint.query || filterRecord['favoriteOnly'] !== fingerprint.favoriteOnly) {
      throw invalid('gallery cursor does not match the active filter')
    }
    return { createdAt, assetId: parseAssetId(assetId) }
  }

  function list(query: GalleryListQuery = {}): GalleryListPage {
    requireLive()
    const favoriteOnly = narrowFavoriteOnly(query.favoriteOnly)
    const queryText = narrowQueryText(query.query)
    const limit = narrowLimit(query.limit)
    const before = query.cursor === undefined || query.cursor === null
      ? null
      : decodeCursor(query.cursor, { query: queryText, favoriteOnly })

    const snapshot = store.readIndex()
    const needle = queryText.toLowerCase()
    const runs = new Map(snapshot.runs.map(run => [run.runId, run]))
    const entries: { asset: GalleryAsset; run: GalleryRun }[] = []
    for (const asset of snapshot.assets) {
      const run = runs.get(asset.runId)
      const slot = run?.slots[asset.index - 1]
      // deleting/deleted 槽不再出现在列表：删除已登记的作品从图库消失。
      if (run === undefined || slot === undefined || slot.save !== 'saved') continue
      if (favoriteOnly && !asset.favorite) continue
      if (needle !== '' && !run.prompt.toLowerCase().includes(needle)) continue
      entries.push({ asset, run })
    }
    entries.sort(({ asset: a }, { asset: b }) => {
      if (keyOlderThan(keyOf(a), keyOf(b))) return 1
      if (keyOlderThan(keyOf(b), keyOf(a))) return -1
      return 0
    })
    const remaining = before === null ? entries : entries.filter(({ asset }) => keyOlderThan(keyOf(asset), before))
    const page = remaining.slice(0, limit)
    const last = page[limit - 1]
    return {
      items: page.map(({ asset, run }) => ({
        ...assetInfo(asset),
        title: titleFromPrompt(run.prompt),
        modelLabel: CREATIVE_IMAGE_MODELS.find(option => option.modelId === run.settings.model)?.displayName ?? run.settings.model,
      })),
      nextCursor: remaining.length > limit && last !== undefined
        ? encodeCursor({ v: 1, before: keyOf(last.asset), filter: { query: queryText, favoriteOnly } })
        : null,
    }
  }

  function assetInfo(asset: GalleryAsset): GalleryAssetInfo {
    return {
      assetId: asset.assetId,
      runId: asset.runId,
      index: asset.index,
      kind: asset.kind,
      createdAt: asset.createdAt,
      mime: asset.mime,
      width: asset.width,
      height: asset.height,
      bytes: asset.bytes,
      favorite: asset.favorite,
    }
  }

  function narrowFavoriteOnly(raw: GalleryListQuery['favoriteOnly']): boolean {
    return raw === true
  }

  function narrowQueryText(raw: GalleryListQuery['query']): string {
    if (raw === undefined || raw === null) return ''
    if ([...raw].length > GALLERY_QUERY_MAX_CODEPOINTS) {
      throw invalid(`query accepts at most ${GALLERY_QUERY_MAX_CODEPOINTS} code points`)
    }
    return raw
  }

  function narrowLimit(raw: GalleryListQuery['limit']): number {
    if (raw === undefined || raw === null) return pageSize.defaultPageSize
    if (!Number.isInteger(raw) || raw < 1 || raw > pageSize.maxPageSize) {
      throw invalid(`limit must be an integer in [1, ${pageSize.maxPageSize}]`, { limit: pageSize.maxPageSize })
    }
    return raw
  }

  // -------------------------------------------------------------------------
  // 详情与收藏。
  // -------------------------------------------------------------------------

  function assetDetail(assetId: AssetId): GalleryAssetDetail {
    requireLive()
    const checked = parseAssetId(assetId)
    const found = findAssetEntry(store.readIndex(), checked)
    if (found === undefined) throw galleryError('CREATIVE_ASSET_NOT_FOUND', 'asset is not available', { assetId: checked })
    if (found.slot.save === 'deleting') {
      throw galleryError('CREATIVE_DELETE_PENDING', 'a delete intent is registered for this asset', { assetId: checked })
    }
    return {
      ...assetInfo(found.asset),
      prompt: found.run.prompt,
      settings: found.run.settings,
    }
  }

  /** 收藏目标预检：未知（含未保存、已删）不泄露存在性；删除中拒绝新的收藏。 */
  function assertFavoriteTarget(assetId: AssetId): void {
    const found = findAssetEntry(store.readIndex(), assetId)
    if (found === undefined) throw galleryError('CREATIVE_ASSET_NOT_FOUND', 'asset is not available', { assetId })
    if (found.slot.save === 'deleting') {
      throw galleryError('CREATIVE_DELETE_PENDING', 'a delete intent is registered for this asset', { assetId })
    }
  }

  async function setFavorite(assetId: AssetId, favorite: boolean): Promise<GalleryFavoriteResult> {
    requireLive()
    const checked = parseAssetId(assetId)
    await review?.('favorite', checked)
    return enqueueAsset(checked, async () => {
      requireLive()
      assertFavoriteTarget(checked)
      const asset = await store.setFavorite(checked, favorite)
      return { assetId: asset.assetId, favorite: asset.favorite, revision: asset.revision }
    })
  }

  // -------------------------------------------------------------------------
  // 删除协调：意图先持久化 → 锁外等租约关闭 → 删文件 → 索引收敛。
  // -------------------------------------------------------------------------

  async function deleteAsset(assetId: AssetId, input: { readonly confirm: boolean }): Promise<GalleryDeleteResult> {
    requireLive()
    if (input.confirm !== true) {
      throw invalid('a delete requires an explicit confirm: true')
    }
    const checked = parseAssetId(assetId)
    await review?.('delete', checked)
    await enqueueAsset(checked, () => finishDelete(checked))
    return { assetId: checked, deleted: true, revision: store.readIndex().revision }
  }

  /** 删除的第二段之后：文件删除（ENOENT 容忍）与索引收敛；收藏与删除共用同项串行链。 */
  async function finishDelete(assetId: AssetId): Promise<void> {
    requireLive()
    // 幂等起点：已登记删除收敛到同一意图；未知作品由 store 拒绝（不泄露存在性）。
    const intent = await store.beginDelete(assetId)
    // 锁外等待活跃租约关闭；此后的新租约被 deleting 检查拒绝，不存在新窗口。
    await awaitIdleFor(assetId)
    const ext = extForAsset(assetId)
    await removeAssetFile(layout.originalPath(assetId, ext), assetId)
    await removeAssetFile(layout.thumbPath(assetId, ext), assetId)
    await store.completeDelete(assetId)
    // 空历史收敛只在批次已终止且全删时生效；进行中的批次保留已删序号。
    await store.pruneRunIfCleared(intent.runId)
  }

  async function removeAssetFile(path: string, assetId: AssetId): Promise<void> {
    try {
      await rm(path, { force: false, recursive: false })
    } catch (error: unknown) {
      // 已登记删除下的 ENOENT 按该件已删处理；其余失败保留可重试状态。
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      const ioCode = errnoOf(error)
      throw galleryError('CREATIVE_DELETE_FAILED', 'the delete could not remove an asset file; the asset stays deleting', {
        assetId,
        ...(ioCode !== null ? { ioCode } : {}),
      })
    }
  }

  // -------------------------------------------------------------------------
  // 读取租约：队列内登记（与索引写原子），锁外打开派生路径。
  // -------------------------------------------------------------------------

  interface LeaseRecord {
    readonly assetId: AssetId
    readonly variant: GalleryFileVariant
    handle: FileHandle | null
    closedSettled: boolean
    /**
     * 句柄释放尝试终结后的失败；`undefined` 表示释放成功（或无句柄可释放）。
     * 只在 `closed` 落定后读取；失败经 close 返回值与删除排空核对投影，不静默。
     */
    releaseError: { readonly error: unknown } | undefined
    readonly closed: Promise<void>
    resolveClosed(): void
  }

  const activeReads = new Map<string, Set<LeaseRecord>>()

  function createLeaseRecord(assetId: AssetId, variant: GalleryFileVariant): LeaseRecord {
    let resolveClosed!: () => void
    const closed = new Promise<void>((resolve) => { resolveClosed = resolve })
    return { assetId, variant, handle: null, closedSettled: false, releaseError: undefined, closed, resolveClosed }
  }

  function registerLease(record: LeaseRecord): void {
    const set = activeReads.get(record.assetId) ?? new Set<LeaseRecord>()
    set.add(record)
    activeReads.set(record.assetId, set)
  }

  function unregisterLease(record: LeaseRecord): void {
    const set = activeReads.get(record.assetId)
    if (set === undefined) return
    set.delete(record)
    if (set.size === 0) activeReads.delete(record.assetId)
  }

  function leasesOf(assetId: AssetId): readonly LeaseRecord[] {
    const set = activeReads.get(assetId)
    return set === undefined ? [] : [...set]
  }

  function allLeaseRecords(): readonly LeaseRecord[] {
    return [...activeReads.values()].flatMap((set) => [...set])
  }

  /** 租约释放失败的稳定投影：`CreativeStoreError` 携带底层 errno。 */
  function releaseErrorOf(error: unknown): CreativeStoreError {
    return new CreativeStoreError('CREATIVE_STORE_IO', 'the gallery read lease could not release its handle', ioErrorDetails(error))
  }

  /**
   * 释放一个租约：句柄真实释放终结后才注销与放行 `closed`——删除与 dispose 在
   * 句柄交出前不得视为已排空。释放失败记录在案并经返回值投影；幂等。
   */
  function closeLease(record: LeaseRecord): Promise<void> {
    if (record.closedSettled) {
      return record.closed.then(() => {
        if (record.releaseError !== undefined) throw releaseErrorOf(record.releaseError.error)
      })
    }
    record.closedSettled = true
    const handle = record.handle
    record.handle = null
    const released = (async (): Promise<void> => {
      try {
        if (handle !== null) await handle.close()
      } catch (error: unknown) {
        record.releaseError = { error }
      } finally {
        // 注销与排空信号只跟在释放尝试终结之后：句柄交出前删除与 dispose 保持等待。
        unregisterLease(record)
        record.resolveClosed()
      }
    })()
    return released.then(() => {
      if (record.releaseError !== undefined) throw releaseErrorOf(record.releaseError.error)
    })
  }

  /**
   * 等待一个作品的全部活跃租约真实释放；释放失败的租约不算已排空，删除改走
   * 可重试失败。删除的第二段文件删除由此先行。
   */
  async function awaitIdleFor(assetId: AssetId): Promise<void> {
    for (;;) {
      const current = leasesOf(assetId)
      if (current.length === 0) return
      await Promise.all(current.map((record) => record.closed))
      for (const record of current) {
        if (record.releaseError !== undefined) {
          const ioCode = errnoOf(record.releaseError.error)
          throw galleryError('CREATIVE_DELETE_FAILED', 'a read lease failed to release its handle; the asset stays deleting', {
            assetId,
            ...(ioCode !== null ? { ioCode } : {}),
          })
        }
      }
    }
  }

  async function openRead(assetId: AssetId, variant: GalleryFileVariant): Promise<GalleryReadLease> {
    requireLive()
    const checked = parseAssetId(assetId)
    await review?.('read', checked)
    // 根队列内与索引写串行：删除标记检查与租约登记原子完成，消除「检查后删除」竞态。
    const found = await runInRootQueue(layout.root, async (): Promise<{ record: LeaseRecord; asset: GalleryAsset }> => {
      requireLiveInQueue()
      const entry = findAssetEntry(store.readIndex(), checked)
      if (entry === undefined) throw galleryError('CREATIVE_ASSET_NOT_FOUND', 'asset is not available', { assetId: checked })
      if (entry.slot.save === 'deleting') {
        throw galleryError('CREATIVE_DELETE_PENDING', 'a delete intent is registered for this asset', { assetId: checked })
      }
      const record = createLeaseRecord(checked, variant)
      registerLease(record)
      return { record, asset: entry.asset }
    })
    const ext = extOf(found.asset.mime)
    const target = variant === 'thumb' ? layout.thumbPath(checked, ext) : layout.originalPath(checked, ext)
    let handle: FileHandle
    try {
      // O_NOFOLLOW 拒绝符号链接；O_NONBLOCK 防受控根内 FIFO 在 open 处挂死；读的必须是真实文件。
      handle = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    } catch (error: unknown) {
      closeLease(found.record)
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw galleryError('CREATIVE_ASSET_FILE_MISSING', 'the stored file for this variant is missing', { assetId: checked, variant })
      }
      throw new CreativeStoreError('CREATIVE_STORE_IO', 'gallery file open failed', ioErrorDetails(error))
    }
    let stats: Stats
    try {
      // fd 上的 stat 不再经过路径：普通文件之外（目录、FIFO、设备）一律按缺件拒绝。
      stats = await handle.stat()
    } catch (error: unknown) {
      await releaseSpareHandle(handle)
      closeLease(found.record)
      throw new CreativeStoreError('CREATIVE_STORE_IO', 'gallery file stat failed', ioErrorDetails(error))
    }
    if (!stats.isFile()) {
      await releaseSpareHandle(handle)
      closeLease(found.record)
      throw galleryError('CREATIVE_ASSET_FILE_MISSING', 'the stored file for this variant is not a regular file', { assetId: checked, variant })
    }
    if (found.record.closedSettled) {
      // 关闭预算超时期间的迟到打开：句柄立即归还，调用方拿到关闭投影。
      await releaseSpareHandle(handle)
      throw galleryError('CREATIVE_GALLERY_CLOSED', 'the gallery was closed while this lease was opening')
    }
    found.record.handle = handle
    return {
      assetId: checked,
      variant,
      mime: found.asset.mime,
      bytes: stats.size,
      width: found.asset.width,
      height: found.asset.height,
      favorite: found.asset.favorite,
      downloadName: `yootun-creative-${checked}.${ext}`,
      handle,
      close: () => closeLease(found.record),
    }
  }

  // -------------------------------------------------------------------------
  // 恢复、续删与缩略图修复。
  // -------------------------------------------------------------------------

  async function pathExists(path: string): Promise<boolean> {
    try {
      // lstat 不跟随链接，且只有普通文件算在场：符号链接、目录与其他条目一律不算。
      const stats = await lstat(path)
      return stats.isFile()
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
      throw new CreativeStoreError('CREATIVE_STORE_IO', 'gallery file scan failed', ioErrorDetails(error))
    }
  }

  /** 缺件扫描：与索引写同根串行，报告只含 saved 槽（deleting 在途删除由续删处置）。 */
  async function scanMissingFiles(): Promise<GalleryMissingFiles> {
    return runInRootQueue(layout.root, async () => {
      requireLiveInQueue()
      const snapshot = store.readIndex()
      const missingOriginals: AssetId[] = []
      const missingThumbs: AssetId[] = []
      for (const asset of snapshot.assets) {
        const run = snapshot.runs.find((candidate) => candidate.runId === asset.runId)
        const slot = run?.slots[asset.index - 1]
        if (run === undefined || slot === undefined || slot.save !== 'saved') continue
        const ext = extOf(asset.mime)
        if (!await pathExists(layout.originalPath(asset.assetId, ext))) missingOriginals.push(asset.assetId)
        if (!await pathExists(layout.thumbPath(asset.assetId, ext))) missingThumbs.push(asset.assetId)
      }
      return { missingOriginals, missingThumbs }
    })
  }

  async function recover(): Promise<GalleryRecoveryOutcome> {
    requireLive()
    const storeReport = await store.recover()
    const missing = await scanMissingFiles()
    return { storeReport, missingOriginals: missing.missingOriginals, missingThumbs: missing.missingThumbs }
  }

  async function resumePendingDeletes(): Promise<GalleryResumeReport> {
    requireLive()
    const intents = [...store.readIndex().pendingDeletes]
    const completed: AssetId[] = []
    const failed: { assetId: AssetId; ioCode: string | null }[] = []
    for (const intent of intents) {
      try {
        await enqueueAsset(intent.assetId, () => finishDelete(intent.assetId))
        completed.push(intent.assetId)
      } catch (error: unknown) {
        // 单件失败不阻断其余续删；该件停在 deleting，下轮或重试收敛。
        const ioCode = errnoOf(error)
        failed.push({ assetId: intent.assetId, ioCode })
      }
    }
    return { completed, failed }
  }

  async function repairThumbs(): Promise<GalleryThumbRepairReport> {
    requireLive()
    if (rebuildThumb === undefined) {
      throw invalid('thumbnail repair requires an injected rebuild seam')
    }
    const { missingThumbs } = await scanMissingFiles()
    const repaired: AssetId[] = []
    const failed: { assetId: AssetId }[] = []
    for (const assetId of missingThumbs) {
      const ext = extForAsset(assetId)
      try {
        await rebuildThumb(assetId, ext)
        // 重建后实文件在场才算修复：失败不冒充成功。
        if (await pathExists(layout.thumbPath(assetId, ext))) repaired.push(assetId)
        else failed.push({ assetId })
      } catch (_rebuildFailed: unknown) {
        failed.push({ assetId })
      }
    }
    return { repaired, failed }
  }

  // -------------------------------------------------------------------------
  // 关闭：先拒新操作，有界等待租约，强制收尾后排空存储。
  // -------------------------------------------------------------------------

  function dispose(): Promise<void> {
    if (closing === null) {
      closed = true
      closing = (async () => {
        const drain = async (): Promise<void> => {
          for (;;) {
            const current = allLeaseRecords()
            if (current.length === 0) return
            await Promise.all(current.map((record) => record.closed))
          }
        }
        let closeTimer: NodeJS.Timeout | undefined
        try {
          // 排空以真实句柄释放为准；预算只决定何时放弃等待转强制关闭。
          await Promise.race([
            drain(),
            new Promise<void>((resolve) => { closeTimer = setTimeout(resolve, closeTimeoutMs) }),
          ])
        } finally {
          // 排空先到时取消预算排程：收尾不留存活定时器（进程不挂满预算时长）。
          if (closeTimer !== undefined) clearTimeout(closeTimer)
        }
        // 预算内未自行释放的租约强制关闭；失败留在记录（调用方 close 时投影），
        // 不阻断其余回收，也不能成为无人消费的 rejection。
        for (const record of allLeaseRecords()) {
          void closeLease(record).catch((_forcedReleaseFailed: unknown) => undefined)
        }
        await drain()
        await store.dispose()
      })()
    }
    return closing
  }

  return {
    layout,
    store,
    list,
    assetDetail,
    setFavorite,
    deleteAsset,
    openRead,
    recover,
    resumePendingDeletes,
    repairThumbs,
    dispose,
  }
}

// ---------------------------------------------------------------------------
// 配置收窄（构造边界；misconfiguration fails loud）。
// ---------------------------------------------------------------------------

function resolvePageSizeConfig(raw: CreativeGalleryOptions['pageSize']): GalleryPageSizeConfig {
  const defaultPageSize = raw?.defaultPageSize ?? DEFAULT_GALLERY_PAGE_SIZE.defaultPageSize
  const maxPageSize = raw?.maxPageSize ?? DEFAULT_GALLERY_PAGE_SIZE.maxPageSize
  if (!Number.isInteger(defaultPageSize) || defaultPageSize < 1) {
    throw invalid('defaultPageSize must be a positive integer')
  }
  if (!Number.isInteger(maxPageSize) || maxPageSize < defaultPageSize) {
    throw invalid('maxPageSize must be an integer not below the default page size')
  }
  return { defaultPageSize, maxPageSize }
}

function resolveCloseTimeoutMs(raw: CreativeGalleryOptions['closeTimeoutMs']): number {
  const value = raw ?? DEFAULT_CLOSE_TIMEOUT_MS
  if (!Number.isInteger(value) || value <= 0) {
    throw invalid('closeTimeoutMs must be a positive integer of milliseconds')
  }
  return value
}

function errnoOf(error: unknown): string | null {
  const fromDetails = (error as { details?: { ioCode?: unknown } }).details?.ioCode
  if (typeof fromDetails === 'string') return fromDetails
  const code = (error as NodeJS.ErrnoException).code
  return typeof code === 'string' ? code : null
}

/** 归还模块自开且从未交出的句柄：回收尽力而为（fd 泄漏风险极低），不叠加第二个错误。 */
async function releaseSpareHandle(handle: FileHandle): Promise<void> {
  try {
    await handle.close()
  } catch (_spareReleaseFailed: unknown) {
    // 句柄已在迟到关闭或系统异常中失效：无调用方可投影，按已终结处理。
  }
}
