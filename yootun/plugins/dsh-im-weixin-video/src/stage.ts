/**
 * 微信视频工作流的本地图片暂存层：只从 IM media store 读取明文，写入进程
 * 私有目录；stagedId 完全由服务端生成，用户提供的媒体 id 永不进入文件名。
 * @module
 */
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { ImChatKey, ImMediaFileItem } from '@deepseek-ai/dsh-im'
import { MediaWorkflowError } from './errors.ts'

/** 暂存层读取 IM 明文所需的宿主面。 */
export interface StageMediaContext {
  /** IM 宿主的媒体读取面。 */
  readonly im: { readonly media: { readFile(chat: ImChatKey, id: string, signal?: AbortSignal): Promise<ImMediaFileItem> } }
}

/** 暂存路径、限额、会话归属与测试注入。 */
export interface StagingLimits {
  /** 暂存根目录。 */
  dir: string
  /** 单图明文上限。 */
  maxBytes: number
  /** TTL，用于幂等命中与过期读取。 */
  ttlMs: number
  /** 托管会话 id；只做摘要，不进入 stagedId。 */
  sessionId: string
  /** 可注入告警日志；只记错误名与路径，不记字节。 */
  logger?: { warn(message: string): void }
  /** 测试注入时钟。 */
  now?: () => number
  /** 测试或插件可注入的独立幂等索引；缺省用进程级默认。 */
  index?: StagingIndex
}

/** 成功暂存的模型可见结果。 */
export interface StagedMedia {
  /** 服务端生成的无路径标识。 */
  stagedId: string
  /** 明文字节数。 */
  size: number
  /** 图片 MIME。 */
  contentType: string
  /** 平台展示名；只作展示，不参与路径。 */
  name?: string
}

/** 暂存旁路元数据；内部诊断与上传使用，不返回模型。 */
export interface StagedMetadata {
  /** 与文件同名的 stagedId。 */
  stagedId: string
  /** 图片 MIME。 */
  contentType: string
  /** 平台展示名。 */
  name?: string
  /** 明文 SHA-256。 */
  sha256: string
  /** 字节数。 */
  size: number
  /** 创建时间。 */
  createdAt: number
  /** 幂等键，防止同一媒体重复落盘。 */
  idempotencyKey: string
}

/** 读取暂存项的结果。 */
export interface ReadStagedResult {
  /** 明文字节。 */
  bytes: Uint8Array
  /** 旁路元数据。 */
  meta: StagedMetadata
}

interface IndexEntry {
  stagedId: string
  createdAt: number
}

/** chat + media id + SHA-256 到 stagedId 的进程内幂等索引。 */
export class StagingIndex {
  private readonly entries = new Map<string, IndexEntry>()
  private readonly flights = new Map<string, Promise<StagedMedia>>()
  /** 每个暂存项的活动占用计数；读取或上传期间大于 0，清扫与卸载不得回收。 */
  private readonly occupants = new Map<string, number>()
  private readonly onPut: (() => void) | undefined
  /** 关闭后拒绝新的暂存写入；已开始的写入照常结算。 */
  #closed = false
  /** 本索引成功创建过的全部 stagedId；卸载清理按它认定自有项，不触碰其他实例的文件。 */
  readonly ownedIds = new Set<string>()

  /**
   * 创建索引；生产装配可登记写入后节流清理回调。
   * @param options - 写入成功回调。
   */
  constructor(options: { onPut?: (() => void) | undefined } = {}) {
    this.onPut = options.onPut
  }

  /**
   * 读取未过期命中。
   * @param key - 幂等键。
   * @param ttlMs - TTL。
   * @param now - 当前时间。
   * @returns stagedId，或 undefined。
   */
  hit(key: string, ttlMs: number, now: number): string | undefined {
    const entry = this.entries.get(key)
    if (entry === undefined) return undefined
    if (now - entry.createdAt > ttlMs) {
      this.entries.delete(key)
      return undefined
    }
    return entry.stagedId
  }

  /**
   * 登记成功暂存。
   * @param key - 幂等键。
   * @param entry - stagedId 与创建时间。
   * @returns nothing。
   */
  put(key: string, entry: IndexEntry): void {
    this.entries.set(key, entry)
    this.ownedIds.add(entry.stagedId)
    this.onPut?.()
  }

  /**
   * 失效一个幂等条目；暂存文件被删除后再次命中时调用。
   * @param key - 幂等键。
   * @returns nothing。
   */
  delete(key: string): void {
    this.entries.delete(key)
  }

  /**
   * 失效一个 stagedId 的全部索引痕迹：幂等条目与所有权登记同步移除。清扫或卸载
   * 回收文件后调用，避免后续命中返回已被删除的标识。
   * @param stagedId - 已被回收的暂存标识。
   * @returns nothing。
   */
  invalidate(stagedId: string): void {
    for (const [key, entry] of this.entries) {
      if (entry.stagedId === stagedId) this.entries.delete(key)
    }
    this.ownedIds.delete(stagedId)
  }

  /**
   * 登记一次活动占用；占用期间清扫与卸载不回收该项，读取与上传结束后必须
   * {@link StagingIndex.vacate}。
   * @param stagedId - 服务端生成的标识。
   * @returns nothing。
   */
  occupy(stagedId: string): void {
    this.occupants.set(stagedId, (this.occupants.get(stagedId) ?? 0) + 1)
  }

  /**
   * 释放一次活动占用；计数归零后该项重新可被回收。
   * @param stagedId - 服务端生成的标识。
   * @returns nothing。
   */
  vacate(stagedId: string): void {
    const remaining = (this.occupants.get(stagedId) ?? 0) - 1
    if (remaining <= 0) this.occupants.delete(stagedId)
    else this.occupants.set(stagedId, remaining)
  }

  /** 一个暂存项是否存在活动占用。 */
  occupied(stagedId: string): boolean {
    return this.occupants.has(stagedId)
  }

  /**
   * 关闭索引：之后的暂存写入立即拒绝，已开始的写入照常结算。受控卸载先关闭
   * 再排空，保证卸载返回后不再有新文件落盘。
   * @returns nothing。
   */
  close(): void {
    this.#closed = true
  }

  /**
   * 合并同一 chat + media id 的并发读取。
   * @param key - chat 与媒体 id 组成的进行中键。
   * @param operation - 首个调用发起的暂存操作。
   * @returns 合并后的暂存结果。
   * @throws {MediaWorkflowError} 索引已关闭时为 `stage_failed`；新写入在卸载期被拒绝。
   */
  async flight(key: string, operation: () => Promise<StagedMedia>): Promise<StagedMedia> {
    if (this.#closed) throw new MediaWorkflowError('stage_failed', 'staging is shutting down; new staging writes are rejected')
    const existing = this.flights.get(key)
    if (existing !== undefined) return existing
    const pending = operation().finally(() => {
      this.flights.delete(key)
    })
    this.flights.set(key, pending)
    return pending
  }

  /**
   * 等待当前全部在途写入结算，期间成功登记的 stagedId 进入 {@link StagingIndex.ownedIds}。
   * 受控卸载在回收文件前调用，保证最后一次写入不被遗留成孤儿；等待期间新开始
   * 的写入不被等待。
   * @returns 全部在途写入结算后 resolve。
   */
  async drain(): Promise<void> {
    while (this.flights.size > 0) {
      await Promise.allSettled([...this.flights.values()])
    }
  }
}

/** 插件进程共享的默认幂等索引。 */
export const defaultStagingIndex = new StagingIndex()

/** 写入后节流清扫的装配默认间隔。 */
const SWEEP_THROTTLE_MS = 60_000

/** 受管暂存生命周期的装配参数。 */
export interface ManagedStagingOptions {
  /** 暂存根目录。 */
  readonly root: string
  /** 过期 TTL；沿用 `age > ttlMs` 过期语义。 */
  readonly ttlMs: number
  /** 可注入告警日志。 */
  readonly logger?: { warn(message: string): void }
  /** 两次清扫的最小间隔毫秒；缺省 60 秒。 */
  readonly throttleMs?: number
}

/**
 * 绑定一个 {@link StagingIndex} 的受管暂存生命周期：写入成功后按节流窗口清扫，
 * 同一时刻至多一个清扫在跑。受控关闭先拒绝新写入，再排空在途清扫与在途写入，
 * 最后回收「已过期且无活动占用的自有项」：未过期的自有项保留在磁盘上，重启后
 * 新一代按持久化记录中的原 stagedId 继续读取；共享根目录下其他实例的文件与
 * 活动占用中的项不触碰，根目录不递归删除。被回收的项同步失效索引。
 */
export class ManagedStaging {
  /** 工具共享的幂等索引与所有权登记。 */
  readonly index: StagingIndex
  /** 暂存根目录。 */
  readonly root: string
  /** 收敛后的告警日志。 */
  readonly logger: { warn(message: string): void } | undefined
  readonly #ttlMs: number
  readonly #throttleMs: number
  #timer: ReturnType<typeof setTimeout> | undefined = undefined
  #lastSweepAt = 0
  #sweep: Promise<void> = Promise.resolve()
  /** 受控关闭已请求；此后写入回调不再排定时器或触发清扫。 */
  #stopping = false

  /**
   * 创建受管暂存；写入成功回调挂到索引上，调用 {@link ManagedStaging.start} 后
   * 才开始清扫。
   * @param options - 根目录、TTL、日志与节流间隔。
   */
  constructor(options: ManagedStagingOptions) {
    this.root = options.root
    this.#ttlMs = options.ttlMs
    this.#throttleMs = options.throttleMs ?? SWEEP_THROTTLE_MS
    this.logger = options.logger
    this.index = new StagingIndex({ onPut: () => { this.#scheduleSweep() } })
  }

  /** 启动后台清扫并登记写入后节流回调。 */
  start(): void {
    void this.sweep()
  }

  /**
   * 运行一次过期清扫；同一时刻至多一个清扫在跑，后到的排在前一个结算之后。
   * 只回收「自有且无活动占用」的过期项，回收的项同步失效索引；单条删除失败
   * 记告警并保留该项，下一次清扫重试，不中断其余条目。
   * @returns 本轮清扫结算后 resolve（失败记告警，不抛出）。
   */
  sweep(): Promise<void> {
    const next = this.#sweep
      .then(() => sweepStaging(
        this.root,
        this.#ttlMs,
        Date.now,
        stagedId => this.index.ownedIds.has(stagedId) && !this.index.occupied(stagedId),
        stagedId => this.index.invalidate(stagedId),
        (stagedId, error) => {
          this.logger?.warn(`yootun-im-weixin-video: staged removal failed (${error instanceof Error ? error.name : 'UnknownError'}) at ${stagedId}`)
        },
      ))
      .catch((error: unknown) => {
        this.logger?.warn(`yootun-im-weixin-video: staging sweep failed: ${error instanceof Error ? error.name : 'UnknownError'}`)
      })
      .then(() => undefined)
    this.#sweep = next
    this.#lastSweepAt = Date.now()
    return next
  }

  /**
   * 受控关闭：拒绝新的暂存写入，停止调度并排空在途清扫与在途写入，再按过期与
   * 占用判定回收自有项。排空期间结算的写入不再排节流定时器，返回后无本实例
   * 排定的清扫。未过期的自有项保留给重启恢复；占用中的项即使过期也保留，由
   * 持有方 vacate 后的下一次清扫回收。
   * @returns 关闭与回收结算后 resolve。
   */
  async shutdown(): Promise<void> {
    this.index.close()
    this.#stopping = true
    if (this.#timer !== undefined) {
      clearTimeout(this.#timer)
      this.#timer = undefined
    }
    await this.#sweep
    await this.index.drain()
    await this.sweep()
  }

  /** 写入成功后的节流清扫入口；受控关闭请求后不再排定时器或触发清扫。 */
  #scheduleSweep(): void {
    if (this.#stopping) return
    const remaining = Math.max(0, this.#throttleMs - (Date.now() - this.#lastSweepAt))
    if (remaining > 0) {
      this.#timer ??= setTimeout(() => {
        this.#timer = undefined
        void this.sweep()
      }, remaining)
      this.#timer.unref()
      return
    }
    void this.sweep()
  }
}

/**
 * 等待一次删除重试。
 * @param ms - 等待毫秒数。
 * @returns 等待完成的 Promise。
 */
async function deleteRetryDelay(ms: number): Promise<void> {
  await new Promise<void>(resolve => { setTimeout(resolve, ms).unref() })
}

/** 服务端生成的暂存标识形态；前 16 位同时是会话摘要目录名。 */
const STAGED_ID_PATTERN = /^[0-9a-f]{16}-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/** Windows 上文件句柄释放延迟造成的可重试删除错误。 */
const RETRYABLE_DELETE_ERRORS = new Set(['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY'])

/** 前三次重试的固定等待；默认四次尝试只等待重试之间的三次。 */
const DELETE_RETRY_DELAYS_MS = [10, 20, 40] as const

/**
 * 顺序删除一个暂存项的二进制与旁路元数据；`force` 把缺失视为成功。
 * @param paths - 由服务端标识派生的完整文件路径。
 * @returns 全部删除完成后 resolve。
 * @throws 文件系统删除失败时透传原始错误。
 */
async function removeStagedPaths(paths: readonly string[]): Promise<void> {
  for (const path of paths) await rm(path, { force: true })
}

/**
 * 计算会话的短摘要目录名。
 * @param sessionId - 托管会话 id。
 * @returns 16 位十六进制摘要。
 */
export function sessionDigest(sessionId: string): string {
  return createHash('sha256').update(sessionId).digest('hex').slice(0, 16)
}

/**
 * 判断一个暂存项是否仍可复用：二进制是非空文件，旁路元数据可解析且标识一致。
 * 只检查存在性不够，半删除或截断的元数据会让后续读取报 `staged_not_found`。
 * @param dir - 暂存根目录。
 * @param stagedId - 服务端生成的标识。
 * @returns 可复用时为 true。
 */
async function stagedItemUsable(dir: string, stagedId: string): Promise<boolean> {
  const sessionDir = join(dir, stagedId.slice(0, 16))
  const binUsable = await stat(join(sessionDir, `${stagedId}.bin`))
    .then(info => info.isFile() && info.size > 0, () => false)
  if (!binUsable) return false
  const meta = await readFile(join(sessionDir, `${stagedId}.json`), 'utf8').then(parseMetadata, () => undefined)
  return meta !== undefined && meta.stagedId === stagedId
}

/**
 * 删除一个暂存项的二进制与旁路元数据文件。
 * 文件不存在视为删除完成；Windows 句柄释放延迟时按可注入节奏做有界重试。
 * @param dir - 暂存根目录。
 * @param stagedId - 服务端生成的标识；不接受调用方路径片段。
 * @param options - 可选重试次数与等待函数。
 * @returns nothing；两个文件都不存在时也正常返回。
 * @throws {MediaWorkflowError} 标识形态不合法、重试用尽或其他文件系统失败时为 `stage_failed`。
 */
export async function removeStaged(
  dir: string,
  stagedId: string,
  options?: { attempts?: number; delay?: (ms: number) => Promise<void> },
): Promise<void> {
  const attempts = options?.attempts ?? 4
  if (!Number.isInteger(attempts) || attempts < 1) {
    throw new TypeError('remove staged attempts must be a positive integer')
  }
  if (!STAGED_ID_PATTERN.test(stagedId)) {
    throw new MediaWorkflowError('stage_failed', 'remove staged received an invalid staged id')
  }
  const wait = options?.delay ?? deleteRetryDelay
  const sessionDir = join(dir, stagedId.slice(0, 16))
  const paths = [join(sessionDir, `${stagedId}.bin`), join(sessionDir, `${stagedId}.json`)]
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      await removeStagedPaths(paths)
      return
    } catch (error: unknown) {
      const code = error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : ''
      const retryable = RETRYABLE_DELETE_ERRORS.has(code)
      const hasRetry = attempt < attempts
      if (!retryable || !hasRetry) {
        throw new MediaWorkflowError('stage_failed', `staged removal failed (${error instanceof Error ? error.name : 'UnknownError'})`)
      }
      const delayMs = DELETE_RETRY_DELAYS_MS[attempt - 1] ?? DELETE_RETRY_DELAYS_MS.at(-1) ?? 0
      await wait(delayMs)
    }
  }
}

/**
 * 将一个 IM 媒体读取并暂存为私有文件。
 * @param ctx - IM media 读取面。
 * @param chat - 媒体所属聊天。
 * @param mediaId - 模型看到的媒体 id。
 * @param signal - 当前工具执行取消信号。
 * @param limits - 暂存根目录与限额。
 * @returns 模型可见的 stagedId 与元信息。
 * @throws {MediaWorkflowError} 稳定错误码；磁盘异常统一 `stage_failed`。
 */
export async function stageMedia(
  ctx: StageMediaContext,
  chat: ImChatKey,
  mediaId: string,
  signal: AbortSignal | undefined,
  limits: StagingLimits,
): Promise<StagedMedia> {
  const index = limits.index ?? defaultStagingIndex
  const now = limits.now ?? Date.now
  const flightKey = `${String(chat)}\0${mediaId}`
  return index.flight(flightKey, async () => {
    const item = await readMedia(ctx, chat, mediaId, signal)
    if (item.skipped !== undefined) throw mapSkipped(item.skipped)
    const bytes = item.data
    if (bytes === undefined) throw new MediaWorkflowError('media_not_found')
    const contentType = item.mime
    if (contentType === undefined || !contentType.toLowerCase().startsWith('image/')) {
      throw new MediaWorkflowError('media_unsupported')
    }
    if (bytes.byteLength > limits.maxBytes) throw new MediaWorkflowError('media_too_large')
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    const idempotencyKey = `${String(chat)}\0${mediaId}\0${sha256}`
    const hit = index.hit(idempotencyKey, limits.ttlMs, now())
    // 暂存文件可能已被重置、换模板或角度替换删除，而索引条目仍在 TTL 内；命中但文件缺失时
    // 失效该条目并重新落盘，避免把已删除的 stagedId 交给后续上传。
    if (hit !== undefined && await stagedItemUsable(limits.dir, hit)) {
      const name = mediaName(item)
      return { stagedId: hit, size: bytes.byteLength, contentType, ...(name === undefined ? {} : { name }) }
    }
    if (hit !== undefined) index.delete(idempotencyKey)
    const staged = await writeStaged(item, bytes, {
      ...limits,
      contentType,
      sha256,
      idempotencyKey,
      createdAt: now(),
    })
    index.put(idempotencyKey, { stagedId: staged.stagedId, createdAt: now() })
    return staged
  })
}

/**
 * 读取一个已暂存文件及其旁路元数据。
 * @param dir - 暂存根目录。
 * @param stagedId - 服务端生成的标识。
 * @param ttlMs - TTL。
 * @param now - 测试注入时钟。
 * @returns 字节与元数据。
 * @throws {MediaWorkflowError} 缺失、过期或内容不一致。
 */
export async function readStaged(dir: string, stagedId: string, ttlMs: number, now: () => number = Date.now): Promise<ReadStagedResult> {
  const sessionDir = join(dir, stagedId.slice(0, 16))
  let raw: string
  try {
    raw = await readFile(join(sessionDir, `${stagedId}.json`), 'utf8')
  } catch {
    throw new MediaWorkflowError('staged_not_found')
  }
  const meta = parseMetadata(raw)
  if (meta === undefined || meta.stagedId !== stagedId) throw new MediaWorkflowError('staged_not_found')
  if (now() - meta.createdAt > ttlMs) throw new MediaWorkflowError('staged_expired')
  const bytes = await readFileBytes(join(sessionDir, `${stagedId}.bin`))
  if (bytes.byteLength !== meta.size) throw new MediaWorkflowError('stage_failed')
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  if (sha256 !== meta.sha256) throw new MediaWorkflowError('stage_failed')
  return { bytes, meta }
}

/**
 * 只删除旁路元数据创建时间已过 TTL 的项；孤儿 `.bin` 留给卸载清理，避免误删。
 * 共享根目录下提供 `owns` 时只回收该判定认领的项（本实例创建的文件），其他实例
 * 的过期文件保留给其拥有者，不按目录或文件年龄认定所有权。每个候选项先按完整
 * 布局核对归属：文件名必须是合法 stagedId 形态、所在目录名等于其会话摘要前缀、
 * 元数据可解析且其 stagedId 与文件名一致；任一不符的项归属不可核实，保留不动，
 * 半写入的 `.tmp` 与旧格式元数据因此一并保留。每个被回收的项在文件删除后回调
 * `onRemoved`，调用方借此同步失效进程内索引；单条删除失败回调 `onFailure` 后
 * 继续处理其余条目，失败项的元数据保留，下一次清扫重试。
 * @param dir - 暂存根目录。
 * @param ttlMs - TTL；沿用原 `age > ttlMs` 过期语义。
 * @param now - 测试注入时钟。
 * @param owns - 可选的所有权判定；缺席时保持单实例行为，清扫全部过期项。
 * @param onRemoved - 可选的回收回调；参数是刚被删除的 stagedId。
 * @param onFailure - 可选的单条删除失败回调；参数是失败项的 stagedId 与错误。
 * @returns 删除的 stagedId 数量。
 */
export async function sweepStaging(
  dir: string,
  ttlMs: number,
  now: () => number = Date.now,
  owns?: (stagedId: string) => boolean,
  onRemoved?: (stagedId: string) => void,
  onFailure?: (stagedId: string, error: unknown) => void,
): Promise<number> {
  let removed = 0
  let sessions: string[]
  try {
    sessions = await readdir(dir)
  } catch {
    return 0
  }
  for (const session of sessions) {
    const sessionDir = join(dir, session)
    let files: string[]
    try {
      files = await readdir(sessionDir)
    } catch {
      continue
    }
    for (const file of files.filter(name => name.endsWith('.json'))) {
      const stagedId = file.slice(0, -'.json'.length)
      if (!STAGED_ID_PATTERN.test(stagedId) || stagedId.slice(0, 16) !== session) continue
      const meta = await readFile(join(sessionDir, file), 'utf8')
        .then(parseMetadata)
        .catch(() => undefined)
      if (meta === undefined || meta.stagedId !== stagedId) continue
      if (now() - meta.createdAt <= ttlMs) continue
      if (owns !== undefined && !owns(stagedId)) continue
      try {
        await rm(join(sessionDir, `${stagedId}.bin`), { force: true })
        await rm(join(sessionDir, file), { force: true })
      } catch (error: unknown) {
        onFailure?.(stagedId, error)
        continue
      }
      onRemoved?.(stagedId)
      removed += 1
    }
  }
  return removed
}

/**
 * 读取 IM 媒体并把接入失败映射为稳定错误。
 * @param ctx - IM media 读取面。
 * @param chat - 媒体所属聊天。
 * @param mediaId - 模型看到的媒体 id。
 * @param signal - 当前工具执行取消信号。
 * @returns IM admission 结果。
 * @throws {MediaWorkflowError} 缺失、过期、超限、不支持或暂存失败。
 */
async function readMedia(
  ctx: StageMediaContext,
  chat: ImChatKey,
  mediaId: string,
  signal: AbortSignal | undefined,
): Promise<ImMediaFileItem> {
  try {
    return await ctx.im.media.readFile(chat, mediaId, signal)
  } catch (error: unknown) {
    if (error instanceof MediaWorkflowError) throw error
    if (error instanceof Error && 'code' in error && error.code === 'access') {
      throw new MediaWorkflowError('media_not_found')
    }
    throw new MediaWorkflowError('media_expired')
  }
}

/**
 * 把 IM skipped 原因映射为稳定错误。
 * @param skipped - IM media store 的未接纳原因。
 * @returns 对应的工作流错误。
 */
function mapSkipped(skipped: string): MediaWorkflowError {
  if (skipped === 'too-large') return new MediaWorkflowError('media_too_large')
  if (skipped === 'unsupported') return new MediaWorkflowError('media_unsupported')
  // disabled / unavailable / limit 表示当前登记不可读；persistence 是宿主
  // 内部存储失败，应让模型按暂存失败处理，而不是要求用户重发。
  if (skipped === 'persistence') return new MediaWorkflowError('stage_failed')
  return new MediaWorkflowError('media_expired')
}

/**
 * 读取媒体展示名；仅作展示，绝不参与路径。
 * @param item - IM admission 结果。
 * @returns 原始展示名，或 undefined。
 */
function mediaName(item: ImMediaFileItem): string | undefined {
  return item.ref.name ?? item.file?.attachment.name
}

/**
 * 解析旁路元数据；不符合契约的文件按缺失处理。
 * @param raw - JSON 文本。
 * @returns 元数据，或 undefined。
 */
function parseMetadata(raw: string): StagedMetadata | undefined {
  try {
    const value: unknown = JSON.parse(raw)
    if (typeof value !== 'object' || value === null) return undefined
    const record = value as Partial<StagedMetadata>
    if (typeof record.stagedId !== 'string' || typeof record.contentType !== 'string') return undefined
    if (typeof record.sha256 !== 'string' || typeof record.size !== 'number' || typeof record.createdAt !== 'number') return undefined
    if (typeof record.idempotencyKey !== 'string') return undefined
    if (!Number.isSafeInteger(record.size) || !Number.isFinite(record.createdAt)) return undefined
    return {
      stagedId: record.stagedId,
      contentType: record.contentType,
      sha256: record.sha256,
      size: record.size,
      createdAt: record.createdAt,
      idempotencyKey: record.idempotencyKey,
      ...(typeof record.name === 'string' ? { name: record.name } : {}),
    }
  } catch {
    return undefined
  }
}

/**
 * 读取暂存字节；缺失按 staged_not_found。
 * @param path - 私有二进制路径。
 * @returns 明文字节。
 * @throws {MediaWorkflowError} 文件缺失。
 */
async function readFileBytes(path: string): Promise<Uint8Array> {
  try {
    return await readFile(path)
  } catch {
    throw new MediaWorkflowError('staged_not_found')
  }
}

/** 内部写入参数，在 {@link StagingLimits} 上补充已派生字段。 */
interface WriteStagedOptions extends StagingLimits {
  /** 当前工具取消信号，透传给临时文件写。 */
  signal?: AbortSignal | undefined
  contentType: string
  sha256: string
  idempotencyKey: string
  createdAt: number
}

/**
 * 先原子写明文，再写旁路元数据；元数据失败时移除孤儿明文。
 * @param item - IM admission 结果。
 * @param bytes - 已校验的图片明文。
 * @param options - 暂存目录、限额与派生元数据。
 * @returns 模型可见结果。
 * @throws {MediaWorkflowError} 所有磁盘失败统一 `stage_failed`。
 */
async function writeStaged(item: ImMediaFileItem, bytes: Uint8Array, options: WriteStagedOptions): Promise<StagedMedia> {
  // 目录摘要必须能从 stagedId 前缀恢复（readStaged 只有根目录和 stagedId）；
  // 文件名主体仍由 randomUUID 生成，不携带媒体 id 或用户字符。
  const stagedId = `${sessionDigest(options.sessionId)}-${randomUUID()}`
  const sessionDir = join(options.dir, sessionDigest(options.sessionId))
  const binaryPath = join(sessionDir, `${stagedId}.bin`)
  const temporaryPath = join(sessionDir, `${stagedId}.tmp`)
  const metadataPath = join(sessionDir, `${stagedId}.json`)
  const name = mediaName(item)
  const metadata: StagedMetadata = {
    stagedId,
    contentType: options.contentType,
    sha256: options.sha256,
    size: bytes.byteLength,
    createdAt: options.createdAt,
    idempotencyKey: options.idempotencyKey,
    ...(name === undefined ? {} : { name }),
  }
  try {
    await mkdir(sessionDir, { recursive: true, mode: 0o700 })
    await writeFile(temporaryPath, bytes, { mode: 0o600, signal: options.signal })
    await rename(temporaryPath, binaryPath)
    await writeFile(metadataPath, `${JSON.stringify(metadata)}\n`, { encoding: 'utf8', mode: 0o600, signal: options.signal })
    return {
      stagedId,
      size: bytes.byteLength,
      contentType: options.contentType,
      ...(name === undefined ? {} : { name }),
    }
  } catch (error: unknown) {
    await rm(temporaryPath, { force: true }).catch(() => undefined)
    await rm(binaryPath, { force: true }).catch(() => undefined)
    options.logger?.warn(`yootun-im-weixin-video: staging failed (${error instanceof Error ? error.name : 'UnknownError'}) at ${binaryPath}`)
    throw new MediaWorkflowError('stage_failed')
  }
}
