/**
 * 本机文件保存管线（实施单 §3.6「写入顺序」）：实现 tracker 的
 * {@linkcode CreativeSavePipeline}——槽位的持久预登记（`fetching` + assetId）
 * 由 tracker 经 store 先于下载完成，本管线随后按已登记 `(runId,index)` 取回
 * 同一产物：下载、解码核验与缩略图编码都在员工根队列之外，随后完成「复核槽
 * 位 → 原件原子发布 → 缩略图原子发布」并返回 `saved` + meta。索引提交按契
 * 约恰好一次：正常路径由 tracker 复核票据后提交，恢复路径由恢复管线在队列
 * 内复核后补写——本管线的正常路径绝不直接提交。下载目标与缩略图
 * 先写同文件系统内独占命名的 staging 临时件（0600），原件按原字节 `rename`
 * 原子发布，半截文件绝不出现在最终路径。下载、解码与缩略图编码是三个最小注
 * 入组件：下载器只接收上层已验证 get 输出的临时 URL 与管线派生的目标路径
 * （受信域、超时、每跳重定向与取消由下载器实现负责，本模块不对任何用户地址
 * 发起实网读取）；解码器对已落盘字节做完整解码核实实际 MIME/像素/大小/哈希；
 * 缩略图编码器从已核验原件生成缩略图。解码或缩略图产出与机械校验不符一律按
 * 保存失败折叠，不冒充成功；缩略图编码失败保留已核验原件并照常返回 `saved`
 * （缺件由 recover 扫描诊断、{@linkcode CreativeFilePipeline.rebuildThumb}
 * 重建），不反复付费重取。失败、取消、关闭与槽位状态变化都在清理临时件后按
 * 与 tracker 迁移表兼容的终态折叠：已关闭折叠为 `CREATIVE_FILE_DISPOSED`、
 * 取消折叠为 `CREATIVE_SAVE_ABORTED`、槽位离开 `fetching` 折叠为
 * `expired`（可达变化只有过期标记，同值写回幂等）。{@linkcode
 * CreativeFilePipeline.recoverFetchingSlots} 落实启动恢复的文件侧：在场原件
 * 先解码核验后补缩略图并提交（已落盘作品不受远端有效期影响）；缺失原件按有
 * 效期分流为可重取或已过期；核验失败的原件只报告不删除，等待有效期内重取原
 * 子覆盖。全部状态在工厂闭包内（模块顶层无可变状态）；索引写入只经 store 公
 * 共 API，不在根队列内嵌套排队，不记录 URL、路径与图片内容。
 * @module
 */
import { lstat, readdir, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { runInRootQueue } from '@yootun/dsh-workbench-host-kit'
import { ioErrorDetails } from './errors.ts'
import { assertOpenAiProductUrl } from './download.ts'
import { parseAssetId, type AssetId, type RunId } from './ids.ts'
import type { GalleryAsset } from './model.ts'
import type { EmployeeRootLayout, OriginalExtension } from './partition.ts'
import type { AssetMeta, CreativeGalleryStore } from './store.ts'
import type { CreativeSavePipeline, SavePipelineInput, SavePipelineOutcome } from './tracker.ts'

// ---------------------------------------------------------------------------
// 注入组件签名（下载器、解码器与缩略图编码器的后续接入面）。
// ---------------------------------------------------------------------------

/** 一次下载请求：URL 是上层已验证 get 输出的临时产物地址，目标由本管线派生。 */
export interface CreativeFileDownloadRequest {
  /** 本次取用的临时输出 URL；只存在于内存，绝不进日志、索引或错误文本。 */
  readonly url: string
  /** 同文件系统 staging 内的独占临时文件路径；实现必须以独占方式新建（不覆盖既有文件）。 */
  readonly targetPath: string
  /** 下载字节上限；实现超限即中止，返回的字节数也由本管线复核。 */
  readonly maxBytes: number
  /** 取消信号：dispose、授权失效与槽位放弃都会触发。 */
  readonly signal: AbortSignal
  /**
   * 本次下载的重定向跳数预算覆盖（只能收紧：整数且 ≤ 装配期预算；0 禁止任何
   * 重定向）。openai 通道产物恒传 0——签名 URL 的路径与任务 ID 绑定，跨跳到
   * 其他域/路径都不可信；省略按装配期预算。
   */
  readonly maxRedirectHops?: number
}

/** 一次下载的结果；`bytes` 是写入目标文件的实际字节数。 */
export interface CreativeFileDownloadResult {
  readonly bytes: number
}

/**
 * 产物下载组件（后续单元按目标打包环境接入）：只消费受信的 get 输出 URL，
 * 负责批准域、端口、地址范围、每跳重定向与连接/读取时长限制，不携带用户凭证、
 * 不经任意代理。失败抛错：携带 `code`（errno 稳定字符串）的失败按文件系统错误
 * 投影，其余按下载失败投影。
 */
export interface CreativeFileDownloader {
  download(request: CreativeFileDownloadRequest): Promise<CreativeFileDownloadResult>
}

/** 一次解码核验请求。 */
export interface CreativeImageDecodeInput {
  /** 待核验的已落盘文件（staging 临时件或已发布原件）。 */
  readonly path: string
  /** 解码像素上限（宽×高）；实现超限即失败。 */
  readonly maxPixels: number
}

/** 一次解码核验的结果：全部字段必须与字节实际内容一致。 */
export interface CreativeImageDecodeResult {
  /** 解码确认的实际 MIME；只接受 PNG/JPEG。 */
  readonly mime: 'image/png' | 'image/jpeg'
  readonly width: number
  readonly height: number
  /** 实际字节数（不是 Content-Length 或文件名暗示值）。 */
  readonly bytes: number
  /** 实际字节的 sha256 小写 hex。 */
  readonly sha256: string
}

/**
 * 图片解码组件（后续单元按目标打包环境接入）：对文件字节做签名解析与完整可
 * 解码性核验，多帧伪装、SVG、损坏数据与超限像素都失败（抛错或返回不符字段，
 * 两者同样被本管线拒绝）。
 */
export interface CreativeImageDecoder {
  decode(input: CreativeImageDecodeInput): Promise<CreativeImageDecodeResult>
}

/** 一次缩略图编码请求。 */
export interface CreativeThumbEncodeRequest {
  /** 已通过解码核验的原图（staging 临时件或已发布原件）。 */
  readonly sourcePath: string
  /** 原件实际 MIME。 */
  readonly mime: GalleryAsset['mime']
  /** staging 内的独占缩略图临时文件路径；实现以独占方式新建。 */
  readonly targetPath: string
  /** 取消信号；重建路径没有外部取消方，传入永不触发的信号。 */
  readonly signal: AbortSignal
}

/**
 * 缩略图编码组件（后续单元按目标打包环境接入）：从原图生成列表缩略图文件。
 * 抛错按缩略图失败处理：保存管线保留原件并照常提交，重建由
 * {@linkcode CreativeFilePipeline.rebuildThumb} 承担。
 */
export interface CreativeThumbEncoder {
  encode(request: CreativeThumbEncodeRequest): Promise<void>
}

// ---------------------------------------------------------------------------
// 稳定错误投影。
// ---------------------------------------------------------------------------

/** Stable machine codes the file pipeline projects; callers branch from these. */
export type CreativeFileErrorCode =
  /** 构造配置非法（预算非正整数等）或入参越界。 */
  | 'CREATIVE_FILE_INVALID'
  /** 管线已关闭：拒绝新的保存、恢复与重建。 */
  | 'CREATIVE_FILE_DISPOSED'
  /** 文件系统失败（errno 记入 details.ioCode）。 */
  | 'CREATIVE_SAVE_IO'
  /** 下载失败：断流、超限、目标不是常规文件或下载器报告不可信。 */
  | 'CREATIVE_SAVE_DOWNLOAD_FAILED'
  /** 解码核验失败：坏字节、返回形状非法、字节不一致或超解码像素。 */
  | 'CREATIVE_SAVE_DECODE_FAILED'
  /** 缩略图编码或发布失败：缺失状态保留，可再次重建。 */
  | 'CREATIVE_SAVE_THUMB_FAILED'
  /** 重建的原件缺失、不是常规文件或未通过解码核验。 */
  | 'CREATIVE_SAVE_SOURCE_INVALID'

/** Structured, non-sensitive fields a caller can act on without parsing the message. */
export interface CreativeFileErrorDetails {
  /** 与本错误关联的 assetId（非敏感关联号）。 */
  readonly assetId?: string
  /** 底层 errno 稳定字符串（如 `ENOSPC`）。 */
  readonly ioCode?: string
}

/**
 * One projected file-pipeline failure: a stable code plus structured details.
 * `name` 固定为类名；上层据此判断是否本域错误。
 */
export class CreativeFileError extends Error {
  /** Stable machine code; callers localize and branch from this, never from the message. */
  readonly code: CreativeFileErrorCode
  /** Structured fields for callers and diagnostics. */
  readonly details: CreativeFileErrorDetails

  /**
   * @param code - stable projection code.
   * @param message - diagnostic text safe for logs (no URLs, image data or paths).
   * @param details - structured fields when applicable.
   */
  constructor(code: CreativeFileErrorCode, message: string, details: CreativeFileErrorDetails = {}) {
    super(message)
    this.name = 'CreativeFileError'
    this.code = code
    this.details = details
  }
}

function fileError(code: CreativeFileErrorCode, message: string, details: CreativeFileErrorDetails = {}): CreativeFileError {
  return new CreativeFileError(code, message, details)
}

// ---------------------------------------------------------------------------
// 恢复报告与组装选项。
// ---------------------------------------------------------------------------

/** 一个 fetching 孤儿的槽位身份（恢复报告条目）。 */
export interface CreativeFetchingSlotRef {
  readonly runId: RunId
  readonly index: number
  readonly assetId: AssetId
}

/** {@linkcode CreativeFilePipeline.recoverFetchingSlots} 的结果。 */
export interface CreativeFetchingRecoveryReport {
  /** 已核验提交（含原件在场但已过远端有效期的作品：落盘后不再受有效期约束）。 */
  readonly committed: readonly CreativeFetchingSlotRef[]
  /** 原件缺失或无效、且远端仍在有效期内：上层恢复轮可对同槽重取同一产物。 */
  readonly retriable: readonly (CreativeFetchingSlotRef & { readonly expiresAt: string | null })[]
  /** 保存窗口已关闭的槽位（缺失且已过期，或提交复核时槽位已被改写）。 */
  readonly expired: readonly CreativeFetchingSlotRef[]
  /** 在场但未通过解码核验的原件：保留现场等待有效期内重取覆盖，不自动删除。 */
  readonly invalidOriginals: readonly (CreativeFetchingSlotRef & { readonly reason: 'decode-failed' | 'extension-mismatch' })[]
  /** 核验通过但索引提交失败：槽位保持 fetching，下一轮恢复按同一流程重试。 */
  readonly uncommitted: readonly CreativeFetchingSlotRef[]
}

/** 管线组装选项；预算为必填配置（misconfiguration fails loud）。 */
export interface CreativeFilePipelineOptions {
  /** 毫秒时钟（有效期判定）；缺省系统时钟。 */
  readonly now?: () => number
  /** 下载字节上限（正整数；来自插件 Config）。 */
  readonly maxDownloadBytes: number
  /** 解码像素上限（正整数；来自插件 Config）。 */
  readonly maxDecodedPixels: number
  /**
   * openai 通道产物的唯一批准下载主机（部署 `downloads.openaiHost`）；
   * `null` 表示本部署未开放 openai 通道——openai run 的产物下载一律按稳定
   * 下载失败结束，绝不放行任何来源。
   */
  readonly openaiDownloadHost: string | null
}

/** 管线组装依赖：store 提供索引与受控路径，三个注入组件承担外部 IO。 */
export interface CreativeFilePipelineDeps {
  readonly store: CreativeGalleryStore
  readonly downloader: CreativeFileDownloader
  readonly decoder: CreativeImageDecoder
  readonly thumbEncoder: CreativeThumbEncoder
}

/** 文件保存管线：单槽取回落盘、缩略图重建、fetching 孤儿恢复与关闭。 */
export interface CreativeFilePipeline extends CreativeSavePipeline {
  /**
   * 以已核验原件重建一个作品的缩略图（gallery 的 `rebuildThumb` 缝）：解码
   * 核验原件后编码并原子发布。原件缺失或核验失败抛
   * `CREATIVE_SAVE_SOURCE_INVALID`；编码或发布失败抛
   * `CREATIVE_SAVE_THUMB_FAILED`。缺失状态保留，可再次重建。
   */
  rebuildThumb(assetId: AssetId, ext: OriginalExtension): Promise<void>
  /**
   * 启动恢复的文件侧：对快照中全部 fetching 槽按「在场原件核验提交、缺失按
   * 有效期分流」处理并报告。不修改非 fetching 槽；重取的触发归上层恢复轮。
   */
  recoverFetchingSlots(): Promise<CreativeFetchingRecoveryReport>
  /** 关闭：此后保存折叠为 `CREATIVE_FILE_DISPOSED`、恢复与重建抛错；在途保存由取消信号与队列内复核隔离。 */
  dispose(): void
}

/** PNG/JPEG 之外的 MIME 一律拒绝。 */
const ACCEPTED_MIMES: readonly string[] = ['image/png', 'image/jpeg']
/** sha256 小写 hex 的形状。 */
const SHA256_PATTERN = /^[0-9a-f]{64}$/u

/** `mime` 对应的原件扩展名。 */
function extensionOf(mime: GalleryAsset['mime']): OriginalExtension {
  return mime === 'image/png' ? 'png' : 'jpeg'
}

/** 构造期预算校验：misconfiguration fails loud。 */
function requirePositiveInteger(value: number, what: string): number {
  if (!Number.isInteger(value) || value <= 0) {
    throw fileError('CREATIVE_FILE_INVALID', `${what} must be a positive integer`)
  }
  return value
}

/**
 * 组装文件保存管线。
 * @param deps - store 与下载/解码/缩略图编码组件。
 * @param options - 时钟与必填预算。
 * @returns the pipeline; all mutable state lives in this closure.
 */
export function createCreativeFilePipeline(deps: CreativeFilePipelineDeps, options: CreativeFilePipelineOptions): CreativeFilePipeline {
  const now = options.now ?? (() => Date.now())
  const maxDownloadBytes = requirePositiveInteger(options.maxDownloadBytes, 'maxDownloadBytes')
  const maxDecodedPixels = requirePositiveInteger(options.maxDecodedPixels, 'maxDecodedPixels')
  const openaiDownloadHost = options.openaiDownloadHost
  const layout: EmployeeRootLayout = deps.store.layout
  let disposed = false

  function requireLive(): void {
    if (disposed) throw fileError('CREATIVE_FILE_DISPOSED', 'the file pipeline is disposed')
  }

  /** staging 内的独占临时件路径：`<assetId>.<orig|thumb>-<随机段>.part`。 */
  function stagingPath(assetId: AssetId, kind: 'orig' | 'thumb'): string {
    return join(layout.stagingDir, `${assetId}.${kind}-${randomUUID().slice(0, 8)}.part`)
  }

  /** 清理本管线的 staging 残件（幂等；不清理他人文件）。 */
  async function removeQuietly(path: string): Promise<void> {
    try {
      await rm(path, { force: true, recursive: false })
    } catch (_gone: unknown) {
      // 清理目标已被并发收尾（store.recover、删除流程等）时 ENOENT 即已达成。
    }
  }

  /** staging 内属于 `assetId` 的全部临时件（受控目录内的前缀匹配）。 */
  async function stagingPathsOf(assetId: AssetId): Promise<string[]> {
    let names: string[]
    try {
      names = await readdir(layout.stagingDir)
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw fileError('CREATIVE_SAVE_IO', 'staging scan failed', ioErrorDetails(error))
    }
    return names.filter((name) => name.startsWith(`${assetId}.`)).map((name) => join(layout.stagingDir, name))
  }

  /** 落盘事实核验：lstat 语义下必须是常规文件（符号链接与目录都拒绝）。 */
  function assertRegularFile(info: { isFile(): boolean; isSymbolicLink(): boolean }, assetId: AssetId, code: CreativeFileErrorCode, message: string): void {
    if (!info.isFile() || info.isSymbolicLink()) {
      throw fileError(code, message, { assetId })
    }
  }

  /** 解码结果与机械校验：任何不符都是核验失败，不进入发布。 */
  function assertDecodedMeta(meta: CreativeImageDecodeResult, byteSize: number, assetId: AssetId): void {
    if (!ACCEPTED_MIMES.includes(meta.mime)) {
      throw fileError('CREATIVE_SAVE_DECODE_FAILED', 'decoded mime is not an accepted image format', { assetId })
    }
    const { width, height } = meta
    if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
      throw fileError('CREATIVE_SAVE_DECODE_FAILED', 'decoded pixel dimensions are not positive integers', { assetId })
    }
    if (width > maxDecodedPixels || height > maxDecodedPixels || width * height > maxDecodedPixels) {
      throw fileError('CREATIVE_SAVE_DECODE_FAILED', 'decoded pixel count exceeds the configured limit', { assetId })
    }
    if (!Number.isInteger(meta.bytes) || meta.bytes !== byteSize) {
      throw fileError('CREATIVE_SAVE_DECODE_FAILED', 'decoded byte count is inconsistent with the staging file', { assetId })
    }
    if (typeof meta.sha256 !== 'string' || !SHA256_PATTERN.test(meta.sha256)) {
      throw fileError('CREATIVE_SAVE_DECODE_FAILED', 'decoded digest is not a normalized sha256 hex string', { assetId })
    }
  }

  /** 槽位当前是否仍处于认领态（fetching 且登记同一 assetId）。 */
  function slotClaimedBy(runId: RunId, index: number, assetId: AssetId): boolean {
    const slot = deps.store.readIndex().runs.find((candidate) => candidate.runId === runId)?.slots[index - 1]
    return slot !== undefined && slot.save === 'fetching' && slot.assetId === assetId
  }

  /** 已折叠失败的稳定投影：errno 带码错误按文件系统错误分流，其余按回退码。 */
  function failureOf(error: unknown, fallbackCode: CreativeFileErrorCode): SavePipelineOutcome {
    if (error instanceof CreativeFileError) return { kind: 'failed', code: error.code }
    const ioCode = (error as NodeJS.ErrnoException).code
    return ioCode !== undefined ? { kind: 'failed', code: 'CREATIVE_SAVE_IO' } : { kind: 'failed', code: fallbackCode }
  }

  /** 清理一个作品的全部 staging 残件（提交段的迟到清理与 `discard` 共用）。 */
  async function discardStaging(assetId: AssetId): Promise<void> {
    for (const path of await stagingPathsOf(assetId)) {
      await removeQuietly(path)
    }
  }

  /** 在受控原件目录内按白名单扩展名定位已发布原件；只认常规文件。 */
  async function findStoredOriginal(assetId: AssetId): Promise<OriginalExtension | null> {
    for (const ext of ['png', 'jpeg'] as const) {
      const path = layout.originalPath(assetId, ext)
      try {
        const info = await lstat(path)
        if (info.isFile() && !info.isSymbolicLink()) return ext
      } catch (error: unknown) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw fileError('CREATIVE_SAVE_IO', 'stored original scan failed', { assetId, ...ioErrorDetails(error) })
        }
      }
    }
    return null
  }

  /**
   * 恢复一个 fetching 槽：核验在场原件、补缩略图（失败不阻断）并在队列内复核
   * 提交。槽位在核验期间被改写时按 `expired-elsewhere` 折叠（不再写槽）。
   */
  async function commitRecoveredSlot(
    runId: RunId,
    slot: { readonly index: number; readonly expiresAt: string | null },
    assetId: AssetId,
    ext: OriginalExtension,
    signal: AbortSignal,
  ): Promise<
    { readonly kind: 'committed' }
    | { readonly kind: 'retriable-decode' }
    | { readonly kind: 'retriable-mismatch' }
    | { readonly kind: 'expired-elsewhere' }
    | { readonly kind: 'uncommitted' }
  > {
    const originalPath = layout.originalPath(assetId, ext)
    let decoded: CreativeImageDecodeResult
    try {
      decoded = await deps.decoder.decode({ path: originalPath, maxPixels: maxDecodedPixels })
      assertDecodedMeta(decoded, (await lstat(originalPath)).size, assetId)
    } catch (_invalid: unknown) {
      return { kind: 'retriable-decode' }
    }
    if (extensionOf(decoded.mime) !== ext) return { kind: 'retriable-mismatch' }

    const meta: AssetMeta = { mime: decoded.mime, width: decoded.width, height: decoded.height, bytes: decoded.bytes, sha256: decoded.sha256 }
    let thumbReady = false
    const thumbTmp = stagingPath(assetId, 'thumb')
    try {
      await deps.thumbEncoder.encode({ sourcePath: originalPath, mime: decoded.mime, targetPath: thumbTmp, signal })
      const thumbInfo = await lstat(thumbTmp)
      thumbReady = thumbInfo.isFile() && !thumbInfo.isSymbolicLink()
    } catch (_thumbFailed: unknown) {
      thumbReady = false
    }
    try {
      if (disposed) return { kind: 'uncommitted' }
      if (!slotClaimedBy(runId, slot.index, assetId)) return { kind: 'expired-elsewhere' }
      if (thumbReady) await rename(thumbTmp, layout.thumbPath(assetId, ext))
      await deps.store.commitAsset(assetId, meta)
      return { kind: 'committed' }
    } catch (_commitFailed: unknown) {
      // 提交失败（含槽位被改写）：原件与核验结论保留，槽位保持 fetching，下轮恢复重试。
      return { kind: 'uncommitted' }
    } finally {
      await removeQuietly(thumbTmp)
    }
  }

  return {
    async fetchAndStore(input: SavePipelineInput): Promise<SavePipelineOutcome> {
      const assetId = input.assetId
      if (disposed) return { kind: 'failed', code: 'CREATIVE_FILE_DISPOSED' }
      if (input.expiresAt !== null && Date.parse(input.expiresAt) < now()) {
        // 链接已过期：不下载、登记未能保存；重试取回同一产物已不可能，绝不改走创建。
        await deps.store.updateSlot(input.runId, input.index, { save: 'expired', expiresAt: input.expiresAt })
        return { kind: 'expired' }
      }
      if (input.signal.aborted) return { kind: 'failed', code: 'CREATIVE_SAVE_ABORTED' }
      if (!slotClaimedBy(input.runId, input.index, assetId)) {
        // 已保存或已离开认领态的槽位不再取回（重复刷新防御）；可达变化折叠为安全终态。
        return { kind: 'expired' }
      }

      const originalTmp = stagingPath(assetId, 'orig')
      let thumbTmp: string | null = null
      let meta: AssetMeta | null = null
      try {
        // 通道分流：openai run 的产物只允许部署配置的精确主机/443/受理任务
        // 原始路径并禁任何重定向（签名 URL 与任务 ID 绑定，跨跳不可信）；
        // 未配置 openaiHost 的部署 fail-closed。Ark 既有行为不变。
        const run = deps.store.readIndex().runs.find((candidate) => candidate.runId === input.runId) ?? null
        const openaiHost = run?.settings.channel === 'openai' ? openaiDownloadHost : null
        if (openaiHost === null && run?.settings.channel === 'openai') {
          return { kind: 'failed', code: 'CREATIVE_SAVE_DOWNLOAD_FAILED' }
        }
        let downloaded: CreativeFileDownloadResult
        try {
          if (openaiHost !== null) {
            assertOpenAiProductUrl({ url: input.url, remoteId: run?.remoteId ?? null, host: openaiHost })
          }
          downloaded = await deps.downloader.download({
            url: input.url,
            targetPath: originalTmp,
            maxBytes: maxDownloadBytes,
            signal: input.signal,
            ...(openaiHost !== null ? { maxRedirectHops: 0 } : {}),
          })
        } catch (error: unknown) {
          return failureOf(error, 'CREATIVE_SAVE_DOWNLOAD_FAILED')
        }
        if (input.signal.aborted) return { kind: 'failed', code: 'CREATIVE_SAVE_ABORTED' }
        const downloadInfo = await lstat(originalTmp)
        assertRegularFile(downloadInfo, assetId, 'CREATIVE_SAVE_DOWNLOAD_FAILED', 'the downloaded staging entry is not a regular file')
        if (downloaded.bytes !== downloadInfo.size || downloadInfo.size > maxDownloadBytes) {
          return {
            kind: 'failed',
            code: 'CREATIVE_SAVE_DOWNLOAD_FAILED',
          }
        }

        let decoded: CreativeImageDecodeResult
        try {
          decoded = await deps.decoder.decode({ path: originalTmp, maxPixels: maxDecodedPixels })
        } catch (error: unknown) {
          return failureOf(error, 'CREATIVE_SAVE_DECODE_FAILED')
        }
        if (input.signal.aborted) return { kind: 'failed', code: 'CREATIVE_SAVE_ABORTED' }
        assertDecodedMeta(decoded, downloaded.bytes, assetId)
        const mime = decoded.mime
        meta = { mime, width: decoded.width, height: decoded.height, bytes: decoded.bytes, sha256: decoded.sha256 }
        const ext = extensionOf(mime)

        // 缩略图在锁外编码：失败不阻断已核验原件的发布，缺失状态可修复。
        let thumbReady = false
        thumbTmp = stagingPath(assetId, 'thumb')
        try {
          await deps.thumbEncoder.encode({ sourcePath: originalTmp, mime, targetPath: thumbTmp, signal: input.signal })
          const thumbInfo = await lstat(thumbTmp)
          assertRegularFile(thumbInfo, assetId, 'CREATIVE_SAVE_THUMB_FAILED', 'the thumbnail staging entry is not a regular file')
          thumbReady = true
        } catch (_thumbFailed: unknown) {
          thumbReady = false
        }
        if (input.signal.aborted) return { kind: 'failed', code: 'CREATIVE_SAVE_ABORTED' }

        // 发布段：索引提交按 {@linkcode CreativeSavePipeline} 契约恰好一次——本
        // 管线只做同槽去重、核验与原子发布，返回 `saved` + meta，由 tracker 复核
        // 票据后提交；恢复路径由 recoverFetchingSlots 在队列内复核后补写。发布与
        // 索引写入都不自建队列——store 原语自带按根串行，管线在队列内再排队会
        // 死锁。发布前复核认领态是同步快照读：槽位已离开认领（过期标记等）不再
        // 发布，折叠为 expired；复核与 rename 之间唯一可达的槽位变化是过期标记，
        // 文件此时已被 reserved 保护，提交时的槽位状态检查兜底。
        if (!slotClaimedBy(input.runId, input.index, assetId)) return { kind: 'expired' }
        await rename(originalTmp, layout.originalPath(assetId, ext))
        if (thumbReady && thumbTmp !== null) {
          try {
            await rename(thumbTmp, layout.thumbPath(assetId, ext))
          } catch (_thumbPublishFailed: unknown) {
            // 原件已发布：缩略图缺失按可修复状态处理，不回退、不冒充缩略图成功。
            thumbReady = false
          }
        }
        return { kind: 'saved', meta }
      } catch (error: unknown) {
        return failureOf(error, 'CREATIVE_SAVE_IO')
      } finally {
        await removeQuietly(originalTmp)
        if (thumbTmp !== null) await removeQuietly(thumbTmp)
      }
    },

    async discard(assetId: AssetId): Promise<void> {
      await discardStaging(assetId)
    },

    async rebuildThumb(assetId: AssetId, ext: OriginalExtension): Promise<void> {
      requireLive()
      const checked = parseAssetId(assetId)
      const originalPath = layout.originalPath(checked, ext)
      let originalInfo: Awaited<ReturnType<typeof lstat>>
      try {
        originalInfo = await lstat(originalPath)
      } catch (error: unknown) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          throw fileError('CREATIVE_SAVE_SOURCE_INVALID', 'the stored original for this asset is missing', { assetId: checked })
        }
        throw fileError('CREATIVE_SAVE_IO', 'stored original scan failed', ioErrorDetails(error))
      }
      assertRegularFile(originalInfo, checked, 'CREATIVE_SAVE_SOURCE_INVALID', 'the stored original is not a regular file')
      let decoded: CreativeImageDecodeResult
      try {
        decoded = await deps.decoder.decode({ path: originalPath, maxPixels: maxDecodedPixels })
        assertDecodedMeta(decoded, originalInfo.size, checked)
        if (extensionOf(decoded.mime) !== ext) {
          throw fileError('CREATIVE_SAVE_SOURCE_INVALID', 'the stored original does not match its registered extension', { assetId: checked })
        }
      } catch (_invalid: unknown) {
        throw fileError('CREATIVE_SAVE_SOURCE_INVALID', 'the stored original failed revalidation', { assetId: checked })
      }
      const thumbTmp = stagingPath(checked, 'thumb')
      try {
        await deps.thumbEncoder.encode({ sourcePath: originalPath, mime: decoded.mime, targetPath: thumbTmp, signal: new AbortController().signal })
        const thumbInfo = await lstat(thumbTmp)
        assertRegularFile(thumbInfo, checked, 'CREATIVE_SAVE_THUMB_FAILED', 'the rebuilt thumbnail staging entry is not a regular file')
        await runInRootQueue(layout.root, async () => {
          if (disposed) throw fileError('CREATIVE_FILE_DISPOSED', 'the file pipeline was disposed before this rebuild committed', { assetId: checked })
          const registered = deps.store.readIndex().runs.some((candidate) => candidate.slots.some((slot) => slot.assetId === checked))
          if (!registered) throw fileError('CREATIVE_SAVE_SOURCE_INVALID', 'the asset was removed before the rebuild committed', { assetId: checked })
          await rename(thumbTmp, layout.thumbPath(checked, ext))
        })
      } catch (error: unknown) {
        if (error instanceof CreativeFileError) throw error
        throw fileError('CREATIVE_SAVE_THUMB_FAILED', 'thumbnail rebuild failed', ioErrorDetails(error))
      } finally {
        await removeQuietly(thumbTmp)
      }
    },

    async recoverFetchingSlots(): Promise<CreativeFetchingRecoveryReport> {
      requireLive()
      const snapshot = deps.store.readIndex()
      const committed: CreativeFetchingSlotRef[] = []
      const retriable: (CreativeFetchingSlotRef & { readonly expiresAt: string | null })[] = []
      const expired: CreativeFetchingSlotRef[] = []
      const invalidOriginals: (CreativeFetchingSlotRef & { readonly reason: 'decode-failed' | 'extension-mismatch' })[] = []
      const uncommitted: CreativeFetchingSlotRef[] = []
      const idleSignal = new AbortController().signal

      for (const run of snapshot.runs) {
        for (const slot of run.slots) {
          if (slot.save !== 'fetching' || slot.assetId === null) continue
          const assetId = slot.assetId
          const ref: CreativeFetchingSlotRef = { runId: run.runId, index: slot.index, assetId }
          const found = await findStoredOriginal(assetId)
          if (found === null) {
            // 原件缺失：有效期内可由恢复轮对同槽重取同一产物；过期则保存窗口关闭。
            if (slot.expiresAt !== null && Date.parse(slot.expiresAt) < now()) {
              await deps.store.updateSlot(run.runId, slot.index, { save: 'expired' })
              expired.push(ref)
            } else {
              retriable.push({ ...ref, expiresAt: slot.expiresAt })
            }
            continue
          }
          const outcome = await commitRecoveredSlot(run.runId, slot, assetId, found, idleSignal)
          if (outcome.kind === 'committed') committed.push(ref)
          else if (outcome.kind === 'retriable-decode') {
            invalidOriginals.push({ ...ref, reason: 'decode-failed' })
            retriable.push({ ...ref, expiresAt: slot.expiresAt })
          } else if (outcome.kind === 'retriable-mismatch') {
            invalidOriginals.push({ ...ref, reason: 'extension-mismatch' })
            retriable.push({ ...ref, expiresAt: slot.expiresAt })
          } else if (outcome.kind === 'expired-elsewhere') expired.push(ref)
          else uncommitted.push(ref)
        }
      }
      return { committed, retriable, expired, invalidOriginals, uncommitted }
    },

    dispose(): void {
      disposed = true
    },
  }
}
