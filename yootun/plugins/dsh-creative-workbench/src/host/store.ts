/**
 * 本机图库索引存储（W5 第一开发单元）：一个员工子根一个 store 实例，构造时
 * 取得跨进程单写者锁并严格装载索引；全部读改写与恢复走 host-kit 的按根队列
 * 与 0600 原子写——同一员工根一次读改写，队列内不再嵌套同根队列。写前用
 * {@linkcode parseGalleryIndex} 复验完整不变量，写失败保持内存快照与磁盘旧
 * 值不动（失败不覆盖）；坏索引在装载时以 `CREATIVE_STORE_INVALID` 停写。
 * 意图身份是员工根内的随机意图 ID：`intentId`（cwi-UUID）经 ids 的稳定映射
 * 派生 runId（同 UUID），{@linkcode CreativeGalleryStore.registerRun} 原子返回
 * 新建/重放的判别结果——只有新建允许上层调用一次 MCP；同一意图改摘要拒绝，
 * 不同意图的相同内容互不影响，内容摘要不是查重键。状态迁移集中在三张表
 * （phase、远端七态、保存七态），`remoteId` 只写一次，保存按
 * `reserveAsset → commitAsset` 顺序且迟到保存被 `CREATIVE_DELETE_PENDING`
 * 拒绝；删除是两段持久化事务（begin 登记 `DeleteIntent` 并标 `deleting`，
 * complete 在文件删除完成后原子移除记录并保留已删序号）。{@linkcode recover}
 * 只做文件系统侧清理与隔离（staging 残留、陌生孤儿文件移入 `staging/isolated`）
 * 并报告待续事项，索引保持不变；补缩略图、重取与续删的调度归后续单元。
 * {@linkcode CreativeGalleryStore.dispose} 同步停止接纳新写，等同根队列收尾
 * （已开始的磁盘操作安全结束、未开始的被队列内复核拒绝）后才释放锁，杜绝
 * 旧实例迟到写入。与通道调用完全解耦：本模块不发网络请求、不解码图片、
 * 不做业务调度。
 * @module
 */
import { existsSync } from 'node:fs'
import { chmod, mkdir, readFile, readdir, rename, rm } from 'node:fs/promises'
import type { Dirent } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { atomicWriteJson, rootQueues, runInRootQueue } from '@yootun/dsh-workbench-host-kit'
import { CreativeStoreError, ioErrorDetails, type CreativeStoreErrorCode, type CreativeStoreErrorDetails } from './errors.ts'
import { isIntentDigest, isIntentId, newAssetId, parseAssetId, parseIntentId, runIdFromIntentId, type AssetId, type RemoteTaskId, type RunId } from './ids.ts'
import {
  parseGalleryIndex,
  REFERENCES_MAX,
  SLOTS_PER_RUN_MAX,
  type DeleteIntent,
  type GalleryAsset,
  type GalleryIndex,
  type GalleryRun,
  type RemoteSlotStatus,
  type RunPhase,
  type RunSettings,
  type RunSlot,
  type SaveStatus,
} from './model.ts'
import type { EmployeeRootLayout } from './partition.ts'
import { acquireWriterLock } from './writer-lock.ts'

export {
  parseGalleryIndex,
  REMOTE_SLOT_STATUSES,
  RUN_PHASES,
  SAVE_STATUSES,
  SLOTS_PER_RUN_MAX,
  REFERENCES_MAX,
  type DeleteIntent,
  type GalleryAsset,
  type GalleryIndex,
  type GalleryRun,
  type RemoteSlotStatus,
  type RunPhase,
  type RunSettings,
  type RunSlot,
  type SaveStatus,
} from './model.ts'

/** 意图登记输入：settings 与张数在此处校验（边界），不补默认值。 */
export interface NewRunInput {
  /** 客户端随机意图 ID（cwi-UUID）：员工根内的意图唯一键，runId 由此稳定派生。 */
  readonly intentId: string
  /** 登记时规范化请求摘要（sha256 hex）：同一意图重放必须一致；不是查重键，不同意图允许相同内容。 */
  readonly intentDigest: string
  readonly prompt: string
  readonly settings: RunSettings
  /** 1–4（协议约束）。 */
  readonly requestedCount: number
  /** 0–10（工作台参考上限）。 */
  readonly referenceCount: number
}

/**
 * {@linkcode CreativeGalleryStore.registerRun} 的判别结果：`created` 表示本次
 * 原子登记新建了意图，只有此时上层才调用一次 MCP 创建；`replayed` 表示同一
 * 意图（同 intentId、同摘要）的重复进入，返回既有 run，上层不再次创建。
 */
export type RegisterRunResult =
  | { readonly outcome: 'created'; readonly run: GalleryRun }
  | { readonly outcome: 'replayed'; readonly run: GalleryRun }

/** commitAsset 的已校验原图元数据（由保存管线在解码核验后提供）。 */
export interface AssetMeta {
  readonly mime: 'image/png' | 'image/jpeg'
  readonly width: number
  readonly height: number
  readonly bytes: number
  readonly sha256: string
}

/** 槽位补丁：只允许显式给出的字段变化，其余保持；迁移合法性按表校验。 */
export interface SlotPatch {
  readonly save?: SaveStatus
  readonly assetId?: AssetId | null
  readonly expiresAt?: string | null
  readonly errorCode?: string | null
}

/** 启动恢复报告：本单元只清理与隔离文件、原样报告待续事项，不做调度。 */
export interface GalleryRecoveryReport {
  /** 已隔离到 `staging/isolated/` 的文件目标路径（索引无法指认的孤儿与陌生名）。 */
  readonly isolatedFiles: readonly string[]
  /** 扫描中未处置的异常条目（如 originals 内的陌生目录）。 */
  readonly scanSkipped: readonly string[]
  /** 已清理的 staging 残留文件路径。 */
  readonly stagingRemoved: readonly string[]
  /** staging 中未删除的异常条目（目录等，不递归删除）。 */
  readonly stagingSkipped: readonly string[]
  /** 待续删除（重启先续删的责任在调用方）。 */
  readonly pendingDeletes: readonly DeleteIntent[]
  /** 正在保存的槽位：上层判定「有已校验原件则补缩略图和索引，否则有效期内重取」。 */
  readonly fetchingSlots: readonly { readonly runId: RunId; readonly index: number; readonly assetId: AssetId; readonly expiresAt: string | null }[]
}

/** store 组装选项（测试注入缝；生产全部缺省）。 */
export interface GalleryStoreOptions {
  /** 带时区 ISO 时间戳来源；缺省系统时钟。 */
  readonly now?: () => string
}

/** 相位迁移表：submitting → tracking → settled；paused 仅往返 tracking；三分支为终态。 */
const PHASE_TRANSITIONS: Readonly<Record<RunPhase, readonly RunPhase[]>> = {
  submitting: ['tracking', 'rejected', 'submissionUnknown'],
  tracking: ['settled', 'paused'],
  paused: ['tracking'],
  rejected: [],
  // submissionUnknown → tracking 仅由只读核实找回入口可达：原意图键经 Tools
  // 只读确认既有受理后补写远端 ID（recoverUnknownRun 内二次裁决），其余路径
  // 仍把 unknown 当终态。
  submissionUnknown: ['tracking'],
  settled: [],
}

/** 远端七态迁移表：受理后按运行推进，终态（含 unknown）不回退。 */
const REMOTE_TRANSITIONS: Readonly<Record<RemoteSlotStatus, readonly RemoteSlotStatus[]>> = {
  pending: ['queued', 'running', 'succeeded', 'failed', 'cancelled', 'expired', 'unknown'],
  queued: ['running', 'succeeded', 'failed', 'cancelled', 'expired', 'unknown'],
  running: ['succeeded', 'failed', 'cancelled', 'expired', 'unknown'],
  succeeded: [],
  failed: [],
  cancelled: [],
  expired: [],
  unknown: [],
}

/** 保存七态迁移表：none → fetching → saved；failed 可重试；expired/deleted 终态；saved → deleting → deleted。 */
/** 槽位远端终态中「确定没有成品」的三态（上游失败 / 取消 / 过期）。 */
const REMOTE_FAILURES: ReadonlySet<RemoteSlotStatus> = new Set<RemoteSlotStatus>(['failed', 'cancelled', 'expired'])
const SAVE_TRANSITIONS: Readonly<Record<SaveStatus, readonly SaveStatus[]>> = {
  none: ['fetching', 'expired'],
  fetching: ['saved', 'failed', 'expired'],
  failed: ['fetching'],
  saved: ['deleting'],
  deleting: ['deleted'],
  expired: [],
  deleted: [],
}

/** 保存状态要求槽上有作品登记（expired 两态皆可：登记后发现链接过期）。 */
const SAVE_WITH_ASSET: readonly SaveStatus[] = ['fetching', 'saved', 'deleting', 'failed']

function storeError(code: CreativeStoreErrorCode, message: string, details: CreativeStoreErrorDetails = {}): CreativeStoreError {
  return new CreativeStoreError(code, message, details)
}

function mapIo(error: unknown, what: string): CreativeStoreError {
  if (error instanceof CreativeStoreError) return error
  return storeError('CREATIVE_STORE_IO', `${what} failed`, ioErrorDetails(error))
}

/**
 * 守卫一次 run 迁移并补齐机械字段（updatedAt、run.revision）：phase 按表、
 * `remoteId` 只写一次、远端与保存迁移按表、槽登记与保存状态成对。违反抛
 * `CREATIVE_STORE_STATE_INVALID`；结构性非法由写前的 parseGalleryIndex 兜底。
 */
function guardRunTransition(previous: GalleryRun, drafted: GalleryRun, now: () => string): GalleryRun {
  if (drafted.phase !== previous.phase && !PHASE_TRANSITIONS[previous.phase].includes(drafted.phase)) {
    throw storeError('CREATIVE_STORE_STATE_INVALID', `run phase cannot move from ${previous.phase} to ${drafted.phase}`)
  }
  if (previous.remoteId !== null && drafted.remoteId !== previous.remoteId) {
    throw storeError('CREATIVE_STORE_STATE_INVALID', 'a settled remote id cannot be replaced or cleared')
  }
  if (drafted.slots.length !== previous.slots.length) {
    throw storeError('CREATIVE_STORE_STATE_INVALID', 'slots cannot be added or removed after registration')
  }
  for (let i = 0; i < previous.slots.length; i += 1) {
    const was = previous.slots[i]
    const nowSlot = drafted.slots[i]
    if (was === undefined || nowSlot === undefined) throw storeError('CREATIVE_STORE_STATE_INVALID', 'slot positions must be stable')
    if (nowSlot.index !== was.index) throw storeError('CREATIVE_STORE_STATE_INVALID', 'slot indexes are immutable')
    if (nowSlot.remote !== was.remote && !REMOTE_TRANSITIONS[was.remote].includes(nowSlot.remote)) {
      throw storeError('CREATIVE_STORE_STATE_INVALID', `slot remote state cannot move from ${was.remote} to ${nowSlot.remote}`)
    }
    if (nowSlot.save !== was.save && !SAVE_TRANSITIONS[was.save].includes(nowSlot.save)) {
      throw storeError('CREATIVE_STORE_STATE_INVALID', `slot save state cannot move from ${was.save} to ${nowSlot.save}`)
    }
    if ((was.save !== nowSlot.save || was.assetId !== nowSlot.assetId) && nowSlot.save !== 'expired') {
      if (SAVE_WITH_ASSET.includes(nowSlot.save) !== (nowSlot.assetId !== null)) {
        throw storeError('CREATIVE_STORE_STATE_INVALID', 'slot.save and slot.assetId must agree on whether an asset is registered')
      }
    }
  }
  const updatedAt = now()
  return { ...drafted, updatedAt, revision: previous.revision + 1 }
}

/** 锁定一个员工的图库存储实例：读改写原子、迁移受守卫、恢复与删除原语齐备。 */
export interface CreativeGalleryStore {
  /** 员工子根布局（路径构造入口）。 */
  readonly layout: EmployeeRootLayout
  /** 当前索引快照（冻结对象；两次写之间引用稳定）。装载失败时实例不存在。 */
  readIndex(): GalleryIndex
  /**
   * 按意图 ID 查回登记 run（cwi→cwr 稳定映射后按 runId 定位）；未命中或格式
   * 非法返回 null。不按内容摘要查找：不同意图的相同内容互不串扰。
   */
  findRunByIntent(intentId: string): GalleryRun | null
  /** 按运行 ID 查回 run；未命中 null。 */
  findRun(runId: RunId): GalleryRun | null
  /**
   * 原子登记一个意图（submitting、N 个 pending 槽；runId 由 intentId 经稳定
   * 映射派生）。同一意图（同 intentId）已登记：摘要一致时返回既有 run
   * （`replayed`，不写盘），摘要不同抛 `CREATIVE_STORE_INTENT_CONFLICT` 并
   * 指认既有记录。不同意图（不同 intentId）各自新建，内容相同也互不影响。
   * 并发登记同一意图恰好一次 `created`。`intentId` 须过格式校验。
   */
  registerRun(input: NewRunInput): Promise<RegisterRunResult>
  /**
   * 原子更新一个 run：`apply` 收当前 run 返回草稿，守卫校验迁移表与
   * `remoteId` 单写后写回（updatedAt 与 run.revision 自动维护）。回调原样
   * 返回当前 run 即真 no-op：不写盘，updatedAt 与 run.revision 原样（排队
   * 窗口内的自我抑制据此保持磁盘与代次原状）。未知 runId 抛
   * `CREATIVE_STORE_RUN_NOT_FOUND`。
   */
  updateRun(runId: RunId, apply: (run: GalleryRun) => GalleryRun): Promise<GalleryRun>
  /**
   * 开始保存一个槽：从 `none` 进入 `fetching` 并持久登记稳定 assetId（可带
   * 远端有效期）。只允许未开始的槽；重复开始抛 `CREATIVE_STORE_STATE_INVALID`。
   */
  reserveAsset(runId: RunId, index: number, options?: { readonly expiresAt?: string | null }): Promise<AssetId>
  /**
   * 保存落定：为 fetching 槽写入作品记录并回 `saved`。槽已登记删除时抛
   * `CREATIVE_DELETE_PENDING`（迟到保存复核后退出），其余不匹配状态抛
   * `CREATIVE_STORE_STATE_INVALID`。
   */
  commitAsset(assetId: AssetId, meta: AssetMeta): Promise<GalleryAsset>
  /** 便捷槽位补丁（走与 {@linkcode CreativeGalleryStore.updateRun} 相同的守卫与管道）。 */
  updateSlot(runId: RunId, index: number, patch: SlotPatch): Promise<GalleryRun>
  /**
   * 设置收藏目标值（非翻转）：同一值不重写、不递增 revision；写入失败由
   * 调用方还原显示，不生成第二份文件。未保存或未知作品抛
   * `CREATIVE_ASSET_NOT_FOUND`。
   */
  setFavorite(assetId: AssetId, favorite: boolean): Promise<GalleryAsset>
  /**
   * 删除第一段：标 `deleting` 并持久登记 `DeleteIntent`（同一次原子写）。
   * 重复登记幂等收敛返回同一意图；未知作品抛 `CREATIVE_ASSET_NOT_FOUND`。
   */
  beginDelete(assetId: AssetId): Promise<DeleteIntent>
  /**
   * 删除第二段：文件删除完成后重入队列原子移除作品与收藏及其关联、槽回
   * `deleted`（保留已删序号）并清除删除意图。未在删除中抛
   * `CREATIVE_STORE_STATE_INVALID`；已删或未知作品抛 `CREATIVE_ASSET_NOT_FOUND`。
   */
  completeDelete(assetId: AssetId): Promise<void>
  /**
   * 空历史清理：仅当全部槽已 `deleted` 且批次已终止（settled/rejected/
   * submissionUnknown）时原子移除该 run；否则保持原样返回 false。
   */
  pruneRunIfCleared(runId: RunId): Promise<boolean>
  /**
   * 本机移除一条不可核查的终态空 run（从最近生成不再显示）：仅 `rejected` /
   * `submissionUnknown`、`remoteId === null` 且全部槽位无作品登记的 run 可移
   * 除——这类记录没有远端任务号、无法核查；其余一律保持原样返回 false。移除
   * 是可见性隐藏而非物理删除：意图键凭据保留在索引内，同 intentId 重放仍按
   * 既有记录幂等收敛、绝不重新发出创建（防移除后同请求重复计费）；hidden run
   * 不进 bootstrap/recent 可见列表，也不因重放、恢复或核实自动回到可见列表。
   * run 已不存在或已隐藏时幂等收敛为 true。只改本机索引记录，不取消、不重发
   * 任何远端任务，也不改动草稿或其他 run。
   */
  removeRunIfDisposable(runId: RunId): Promise<boolean>
  /**
   * 只读核实命中后的受控找回：仅当 run 仍是可见（未 hidden）的
   * `submissionUnknown`、`remoteId === null` 且全部槽位仍在受理前 `pending`
   * 时，把远端任务 ID 单写为本次确认值并迁移到 `tracking`（触发上层恢复
   * 跟踪），否则零变化返回 `null`——队列内复核使核实与移除并发时以先落定者
   * 为准，已移除（hidden）记录绝不因此复活。远端 ID 只来自只读核实工具的
   * 确认投影，本入口不接受任何其他来源。
   * @param runId - the unknown run to recover.
   * @param remoteId - the server-side task id from the confirmed lookup receipt.
   * @returns the recovered run snapshot, or `null` when the run was not recoverable.
   */
  recoverUnknownRun(runId: RunId, remoteId: RemoteTaskId): Promise<GalleryRun | null>
  /**
   * 启动恢复扫描：清理 staging 残留（不递归删除目录）、把索引无法指认的
   * 陌生孤儿文件隔离到 `staging/isolated/`（索引中已登记的 assetId 一律
   * 保留，含 fetching 槽已登记但尚无作品记录的原件），并原样报告待续删除
   * 与 fetching 槽位。本方法不修改索引、不做补齐与重取调度。
   */
  recover(): Promise<GalleryRecoveryReport>
  /**
   * 关闭本实例：同步停止接纳新写（此后一切变更立即拒绝），等同根队列中已
   * 入队的写与恢复收尾——已实际开始的磁盘操作安全结束，未开始的被队列内
   * 复核拒绝为迟到写——之后才释放单写者锁。幂等；并发调用共享同一次收尾并
   * 同等完成。不得在同根队列任务内调用（等待自身所在队列会挂起）。
   */
  dispose(): Promise<void>
}

/**
 * 打开一个员工的图库存储：建目录（0700）、取跨进程单写者锁、严格装载索引。
 * 任一步失败（含 `CREATIVE_STORE_BUSY` 与坏索引的 `CREATIVE_STORE_INVALID`）
 * 实例不存在且锁已释放；装载失败绝不当作空图库。
 * @param layout - the employee root layout.
 * @param options - clock injection (tests); all defaults in production.
 * @returns the opened store.
 */
export async function openCreativeGalleryStore(layout: EmployeeRootLayout, options: GalleryStoreOptions = {}): Promise<CreativeGalleryStore> {
  const now = options.now ?? (() => new Date().toISOString())
  for (const dir of [layout.root, layout.originalsDir, layout.thumbsDir, layout.stagingDir]) {
    try {
      await mkdir(dir, { recursive: true, mode: 0o700 })
      await chmod(dir, 0o700)
    } catch (error: unknown) {
      // Windows 上 chmod 语义有限，失败不致命（与既有工作台状态目录同口径）。
      if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw mapIo(error, 'gallery directory preparation')
    }
  }
  const lock = await acquireWriterLock(layout.lockFile)
  let snapshot: GalleryIndex
  try {
    snapshot = await loadIndex()
  } catch (error: unknown) {
    await lock.release()
    throw error
  }
  let disposed = false
  /** dispose 的共享收尾（排空 → 释放锁）；null 表示尚未请求关闭。 */
  let closing: Promise<void> | null = null

  /** Require a live store for any mutation. */
  function requireLive(): void {
    if (disposed) throw storeError('CREATIVE_STORE_STATE_INVALID', 'the gallery store is disposed')
  }

  /** 队列任务起点的一致复核：关闭前入队、关闭后才开始的写与恢复一律拒绝。 */
  function requireLiveInQueue(): void {
    if (disposed) throw storeError('CREATIVE_STORE_STATE_INVALID', 'the gallery store was disposed before this queued operation began')
  }

  /**
   * 唯一的写管道：同根队列内读改写，任务起点复核关闭（迟到写拒绝），写前
   * 复验完整不变量，成功后原子落盘并才更新内存快照；写失败内存快照保持旧
   * 值（失败不覆盖）。无变化不写盘。
   */
  async function write(mutator: (index: GalleryIndex) => GalleryIndex): Promise<GalleryIndex> {
    requireLive()
    return runInRootQueue(layout.root, async () => {
      requireLiveInQueue()
      const current = snapshot
      const drafted = mutator(current)
      if (drafted === current) return current
      const next = parseGalleryIndex({ ...drafted, revision: current.revision + 1 })
      try {
        await atomicWriteJson(layout.indexFile, next)
      } catch (error: unknown) {
        throw mapIo(error, 'gallery index write')
      }
      snapshot = next
      return next
    })
  }

  function runOf(index: GalleryIndex, runId: RunId): GalleryRun {
    const run = index.runs.find((candidate) => candidate.runId === runId)
    if (run === undefined) throw storeError('CREATIVE_STORE_RUN_NOT_FOUND', 'run is not registered', { runId })
    return run
  }

  function runWithSlot(index: GalleryIndex, runId: RunId, index1: number): { run: GalleryRun; slot: RunSlot; slotIndex: number } {
    const run = runOf(index, runId)
    const slotIndex = index1 - 1
    const slot = Number.isInteger(slotIndex) && slotIndex >= 0 && slotIndex < run.slots.length ? run.slots[slotIndex] : undefined
    if (slot === undefined) throw storeError('CREATIVE_STORE_SLOT_NOT_FOUND', 'slot index is outside the registered batch', { runId })
    return { run, slot, slotIndex }
  }

  function replaceRun(index: GalleryIndex, run: GalleryRun): GalleryIndex {
    return { ...index, runs: index.runs.map((candidate) => (candidate.runId === run.runId ? run : candidate)) }
  }

  /** 定位一个作品记录及其槽位；未知（含已删）一律 ASSET_NOT_FOUND，不泄露存在性。 */
  function assetWithSlot(index: GalleryIndex, assetId: AssetId): { asset: GalleryAsset; run: GalleryRun; slot: RunSlot; slotIndex: number } {
    const asset = index.assets.find((candidate) => candidate.assetId === assetId)
    if (asset === undefined) throw storeError('CREATIVE_ASSET_NOT_FOUND', 'asset is not registered', { assetId })
    const { run, slot, slotIndex } = runWithSlot(index, asset.runId, asset.index)
    if (slot.assetId !== assetId) throw storeError('CREATIVE_ASSET_NOT_FOUND', 'asset is not registered', { assetId })
    return { asset, run, slot, slotIndex }
  }

  async function loadIndex(): Promise<GalleryIndex> {
    let raw: string
    try {
      raw = await readFile(layout.indexFile, 'utf8')
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return parseGalleryIndex({ version: 1, revision: 0, runs: [], assets: [], pendingDeletes: [] })
      }
      throw mapIo(error, 'gallery index read')
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch (_malformed: unknown) {
      // 半截或非 JSON 的索引必须停写：绝不当作空图库覆盖。
      throw new CreativeStoreError('CREATIVE_STORE_INVALID', 'gallery index rejected: index.json is not valid JSON')
    }
    return parseGalleryIndex(parsed)
  }

  return {
    layout,
    readIndex(): GalleryIndex {
      return snapshot
    },
    findRunByIntent(intentId: string): GalleryRun | null {
      if (!isIntentId(intentId)) return null
      const runId = runIdFromIntentId(intentId)
      return snapshot.runs.find((candidate) => candidate.runId === runId) ?? null
    },
    findRun(runId: RunId): GalleryRun | null {
      return snapshot.runs.find((candidate) => candidate.runId === runId) ?? null
    },
    async registerRun(input: NewRunInput): Promise<RegisterRunResult> {
      requireLive()
      const intentId = parseIntentId(input.intentId)
      if (!isIntentDigest(input.intentDigest)) {
        throw new CreativeStoreError('CREATIVE_STORE_INVALID', 'intent digest must be a normalized sha256 hex digest')
      }
      const requestedCount = asCount(input.requestedCount, 1, SLOTS_PER_RUN_MAX, 'requestedCount')
      const referenceCount = asCount(input.referenceCount, 0, REFERENCES_MAX, 'referenceCount')
      const runId = runIdFromIntentId(intentId)
      // per-call 闭包标记：write 的队列任务同步段内赋值、await 之后读取；
      // 队列串行保证并发登记恰好一次 created（后到者命中派生 runId 走重放分支）。
      let replayed = false
      const registered = await write((index) => {
        const existing = index.runs.find((candidate) => candidate.runId === runId)
        if (existing !== undefined) {
          if (existing.intentDigest !== input.intentDigest) {
            throw storeError('CREATIVE_STORE_INTENT_CONFLICT', 'the same intent id is already registered with a different digest', { existingRunId: existing.runId })
          }
          replayed = true
          return index
        }
        const createdAt = now()
        const run: GalleryRun = {
          version: 1,
          runId,
          intentDigest: input.intentDigest,
          remoteId: null,
          kind: 'image',
          createdAt,
          updatedAt: createdAt,
          phase: 'submitting',
          requestedCount,
          prompt: input.prompt,
          settings: { ...input.settings },
          referenceCount,
          slots: Array.from({ length: requestedCount }, (_, i) => ({
            index: i + 1,
            remote: 'pending',
            save: 'none',
            assetId: null,
            expiresAt: null,
            errorCode: null,
          })),
          revision: 1,
        }
        return { ...index, runs: [...index.runs, run] }
      })
      const run = runOf(registered, runId)
      return replayed ? { outcome: 'replayed', run } : { outcome: 'created', run }
    },
    async updateRun(runId, apply): Promise<GalleryRun> {
      const updated = await write((index) => {
        const run = runOf(index, runId)
        const drafted = apply(run)
        // 回调原样返回当前 run 即真 no-op：不进守卫、不动时间戳与 revision、
        // 不写盘（排队窗口内的自我抑制据此保持磁盘与代次原状）。
        if (drafted === run) return index
        const guarded = guardRunTransition(run, drafted, now)
        return replaceRun(index, guarded)
      })
      return runOf(updated, runId)
    },
    async reserveAsset(runId, index1, reserveOptions = {}): Promise<AssetId> {
      const assetId = newAssetId()
      await write((index) => {
        const { run, slot, slotIndex } = runWithSlot(index, runId, index1)
        if (slot.save !== 'none') throw storeError('CREATIVE_STORE_STATE_INVALID', 'saving can only start on a slot that never started', { runId })
        const nextSlot: RunSlot = {
          ...slot,
          save: 'fetching',
          assetId,
          expiresAt: reserveOptions.expiresAt !== undefined ? reserveOptions.expiresAt : slot.expiresAt,
        }
        const guarded = guardRunTransition(run, { ...run, slots: run.slots.map((candidate, i) => (i === slotIndex ? nextSlot : candidate)) }, now)
        return replaceRun(index, guarded)
      })
      return assetId
    },
    async commitAsset(assetId, meta): Promise<GalleryAsset> {
      const committed = await write((index) => {
        const hit = index.runs.flatMap((run) => run.slots.map((slot, slotIndex) => ({ run, slot, slotIndex })))
          .find((entry) => entry.slot.assetId === assetId)
        if (hit === undefined) throw storeError('CREATIVE_ASSET_NOT_FOUND', 'asset id was never registered on a slot', { assetId })
        if (hit.slot.save === 'deleting') {
          throw storeError('CREATIVE_DELETE_PENDING', 'a delete intent is registered for this slot; late saves must recheck and exit', { assetId, runId: hit.run.runId })
        }
        if (hit.slot.save !== 'fetching') {
          throw storeError('CREATIVE_STORE_STATE_INVALID', 'asset records are committed on fetching slots only', { assetId })
        }
        const nextSlot: RunSlot = { ...hit.slot, save: 'saved' }
        const guarded = guardRunTransition(hit.run, { ...hit.run, slots: hit.run.slots.map((candidate, i) => (i === hit.slotIndex ? nextSlot : candidate)) }, now)
        const asset: GalleryAsset = {
          version: 1,
          assetId,
          runId: hit.run.runId,
          index: hit.slot.index,
          kind: 'image',
          createdAt: now(),
          mime: meta.mime,
          width: meta.width,
          height: meta.height,
          bytes: meta.bytes,
          sha256: meta.sha256,
          favorite: false,
          revision: 1,
        }
        return { ...replaceRun(index, guarded), assets: [...index.assets, asset] }
      })
      const { asset } = assetWithSlot(committed, assetId)
      return asset
    },
    async updateSlot(runId, index1, patch): Promise<GalleryRun> {
      const updated = await write((index) => {
        const { run, slot, slotIndex } = runWithSlot(index, runId, index1)
        const nextSlot: RunSlot = {
          ...slot,
          save: patch.save ?? slot.save,
          assetId: patch.assetId !== undefined ? patch.assetId : slot.assetId,
          expiresAt: patch.expiresAt !== undefined ? patch.expiresAt : slot.expiresAt,
          errorCode: patch.errorCode !== undefined ? patch.errorCode : slot.errorCode,
        }
        const guarded = guardRunTransition(run, { ...run, slots: run.slots.map((candidate, i) => (i === slotIndex ? nextSlot : candidate)) }, now)
        return replaceRun(index, guarded)
      })
      return runOf(updated, runId)
    },
    async setFavorite(assetId, favorite): Promise<GalleryAsset> {
      const after = await write((index) => {
        const { asset } = assetWithSlot(index, assetId)
        if (asset.favorite === favorite) return index
        const nextAsset: GalleryAsset = { ...asset, favorite, revision: asset.revision + 1 }
        return { ...index, assets: index.assets.map((candidate) => (candidate.assetId === assetId ? nextAsset : candidate)) }
      })
      const { asset } = assetWithSlot(after, assetId)
      return asset
    },
    async beginDelete(assetId): Promise<DeleteIntent> {
      const after = await write((index) => {
        const { run, slot, slotIndex } = assetWithSlot(index, assetId)
        if (slot.save === 'deleting') return index
        if (slot.save !== 'saved') throw storeError('CREATIVE_STORE_STATE_INVALID', 'only saved works can be deleted', { assetId })
        const nextSlot: RunSlot = { ...slot, save: 'deleting' }
        const guarded = guardRunTransition(run, { ...run, slots: run.slots.map((candidate, i) => (i === slotIndex ? nextSlot : candidate)) }, now)
        const intent: DeleteIntent = { assetId, runId: run.runId, index: slot.index, startedAt: now() }
        return { ...replaceRun(index, guarded), pendingDeletes: [...index.pendingDeletes, intent] }
      })
      return after.pendingDeletes.find((intent) => intent.assetId === assetId) ?? throwMissingDeleteIntent(assetId)
    },
    async completeDelete(assetId): Promise<void> {
      await write((index) => {
        const { run, slot, slotIndex } = assetWithSlot(index, assetId)
        if (slot.save !== 'deleting') throw storeError('CREATIVE_STORE_STATE_INVALID', 'only deleting slots can complete a delete', { assetId })
        const nextSlot: RunSlot = { ...slot, save: 'deleted', assetId: null }
        const guarded = guardRunTransition(run, { ...run, slots: run.slots.map((candidate, i) => (i === slotIndex ? nextSlot : candidate)) }, now)
        return {
          ...replaceRun(index, guarded),
          assets: index.assets.filter((candidate) => candidate.assetId !== assetId),
          pendingDeletes: index.pendingDeletes.filter((candidate) => candidate.assetId !== assetId),
        }
      })
    },
    async pruneRunIfCleared(runId): Promise<boolean> {
      let removable = false
      const after = await write((index) => {
        const run = index.runs.find((candidate) => candidate.runId === runId)
        if (run === undefined) return index
        const terminated = run.phase === 'settled' || run.phase === 'rejected' || run.phase === 'submissionUnknown'
        if (!terminated || !run.slots.every((slot) => slot.save === 'deleted')) return index
        removable = true
        return { ...index, runs: index.runs.filter((candidate) => candidate.runId !== runId) }
      })
      return removable && !after.runs.some((candidate) => candidate.runId === runId)
    },
    async removeRunIfDisposable(runId): Promise<boolean> {
      let removed = false
      const after = await write((index) => {
        const run = index.runs.find((candidate) => candidate.runId === runId)
        if (run === undefined) {
          // 已不存在：重复移除与重启后的再次移除按幂等收敛为成功。
          removed = true
          return index
        }
        if (run.hidden === true) {
          // 已移除：幂等收敛，不动其余字段。
          removed = true
          return index
        }
        // 只隐藏「确定终态且从未登记作品」的空 run：不可核查的终态（没有远端
        // 任务号），或上游已明确失败/取消/过期的 settled 批次（全部槽位终态失
        // 败）。有远端 ID 但仍可能产出作品、未终态、有作品或保存中槽的 run 一
        // 律保持原样（真实进行中任务与作品不可能被本入口移除）。隐藏不物理删
        // 除：意图键凭据保留在索引内，同 intentId 重放仍按既有记录幂等收敛。
        const blank = run.slots.every((slot) => slot.assetId === null)
        const failedBlank = run.phase === 'settled' && run.slots.length > 0
          && run.slots.every((slot) => REMOTE_FAILURES.has(slot.remote))
        const disposable = blank && (failedBlank
          || ((run.phase === 'rejected' || run.phase === 'submissionUnknown') && run.remoteId === null))
        if (!disposable) return index
        removed = true
        return {
          ...index,
          runs: index.runs.map((candidate) => candidate.runId === runId ? { ...candidate, hidden: true as const } : candidate),
        }
      })
      return removed || after.runs.find((candidate) => candidate.runId === runId)?.hidden === true
    },
    async recoverUnknownRun(runId, remoteId): Promise<GalleryRun | null> {
      let recovered: GalleryRun | null = null
      await write((index) => {
        const run = index.runs.find((candidate) => candidate.runId === runId)
        // 队列内复核：可见（未 hidden）unknown、无 ID、槽位未离开受理前态才可
        // 找回；核实期间被移除或已先被跟踪的 run 零变化（并发以先落定者为准）。
        const recoverable = run !== undefined
          && run.hidden !== true
          && run.phase === 'submissionUnknown'
          && run.remoteId === null
          && run.slots.every((slot) => slot.remote === 'pending')
        if (!recoverable) return index
        recovered = guardRunTransition(run, { ...run, phase: 'tracking', remoteId, updatedAt: now() }, now)
        return replaceRun(index, recovered)
      })
      return recovered
    },
    async recover(): Promise<GalleryRecoveryReport> {
      requireLive()
      // 恢复与写在同一根队列串行：dispose 的排空收尾因此覆盖进行中的恢复。
      return runInRootQueue(layout.root, async () => {
        requireLiveInQueue()
        const isolatedDir = join(layout.stagingDir, ISOLATED_DIR_NAME)
        await mkdir(isolatedDir, { recursive: true, mode: 0o700 })
        const index = snapshot
        // 已登记 assetId（含 fetching 槽与删除中槽）：其原件与缩略图一律保留。
        const reserved = new Set<string>()
        for (const run of index.runs) {
          for (const slot of run.slots) {
            if (slot.assetId !== null) reserved.add(slot.assetId)
          }
        }
        for (const asset of index.assets) reserved.add(asset.assetId)

        const isolatedFiles: string[] = []
        const scanSkipped: string[] = []
        for (const dir of [layout.originalsDir, layout.thumbsDir]) {
          for (const entry of await listRemovableEntries(dir)) {
            if (entry === null) continue
            if (entry.kind === 'other') {
              scanSkipped.push(entry.path)
              continue
            }
            const stored = parseStoredFileName(entry.name)
            if (stored === null || !reserved.has(stored.assetId)) {
              // 陌生孤儿文件：移入隔离区供提示与人工核对，不凭目录扫描入库；
              // 同名冲突（上一轮隔离过）时追加随机段，不覆盖旧隔离产物。
              let target = join(isolatedDir, entry.name)
              if (existsSync(target)) target = join(isolatedDir, `${entry.name}-${randomUUID().slice(0, 8)}`)
              await rename(entry.path, target)
              isolatedFiles.push(target)
            }
          }
        }
        const stagingRemoved: string[] = []
        const stagingSkipped: string[] = []
        for (const entry of await listRemovableEntries(layout.stagingDir)) {
          if (entry === null || entry.name === ISOLATED_DIR_NAME) continue
          if (entry.kind === 'other') {
            stagingSkipped.push(entry.path)
            continue
          }
          await rm(entry.path, { force: true, recursive: false })
          stagingRemoved.push(entry.path)
        }

        const fetchingSlots = index.runs.flatMap((run) => run.slots
          .filter((slot): slot is RunSlot & { assetId: AssetId } => slot.save === 'fetching' && slot.assetId !== null)
          .map((slot) => ({ runId: run.runId, index: slot.index, assetId: slot.assetId, expiresAt: slot.expiresAt })))
        return {
          isolatedFiles,
          scanSkipped,
          stagingRemoved,
          stagingSkipped,
          pendingDeletes: index.pendingDeletes,
          fetchingSlots,
        }
      })
    },
    dispose(): Promise<void> {
      if (closing === null) {
        // 同步停止接纳新写（requireLive 立即拒绝）；随后等待同根队列中全部
        // 已入队任务收尾——已实际开始的磁盘操作与恢复安全结束，未开始的被
        // 队列内复核拒绝为迟到写——之后才释放单写者锁。并发 dispose 共享此收尾。
        disposed = true
        const tail = rootQueues.get(layout.root)
        closing = (tail === undefined ? Promise.resolve() : tail.catch(() => undefined)).then(() => lock.release())
      }
      return closing
    },
  }
}

function throwMissingDeleteIntent(assetId: AssetId): never {
  throw storeError('CREATIVE_STORE_STATE_INVALID', 'delete intent vanished before returning', { assetId })
}

function asCount(value: number, min: number, max: number, what: string): number {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new CreativeStoreError('CREATIVE_STORE_INVALID', `${what} must be an integer in [${min}, ${max}]`)
  }
  return value
}

/** staging 内的隔离区目录名（恢复产物；不属于临时残留，不被清理）。 */
const ISOLATED_DIR_NAME = 'isolated'

/** 目录条目的可处置分类：文件与符号链接可删/可移；目录等其他条目跳过不递归。 */
type ScannedEntry = { readonly name: string; readonly path: string; readonly kind: 'removable' | 'other' }

/**
 * 列出目录中可直接处置的条目；符号链接按链接本身处置（unlink/rename 不跟随，
 * 绝不进入链接目标）。目录不存在视为无条目。
 */
async function listRemovableEntries(dir: string): Promise<ScannedEntry[]> {
  let entries: Dirent[]
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw mapIo(error, 'gallery scan')
  }
  return entries.map((entry) => ({
    name: entry.name,
    path: join(dir, entry.name),
    kind: entry.isFile() || entry.isSymbolicLink() ? 'removable' : 'other',
  }))
}

/** `originals/<assetId>.<ext>` 的文件名解析；不匹配视为陌生文件。 */
function parseStoredFileName(name: string): { readonly assetId: AssetId; readonly ext: string } | null {
  const dot = name.lastIndexOf('.')
  if (dot <= 0) return null
  const stem = name.slice(0, dot)
  const ext = name.slice(dot + 1)
  if (ext !== 'png' && ext !== 'jpeg') return null
  try {
    return { assetId: parseAssetId(stem), ext }
  } catch (_notAnAssetId: unknown) {
    // 陌生文件名（非本模块生成的 assetId）：按孤儿处置。
    return null
  }
}
