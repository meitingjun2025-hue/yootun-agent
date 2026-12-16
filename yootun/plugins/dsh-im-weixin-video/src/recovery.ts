/**
 * 生成记录的持久化与启动恢复：`yootun_weixin_video` 存储域版本 1、表
 * `sessions`。同一张表承载三类记录：操作行以意图 id 为键，草稿行以
 * `sessionId + generation` 派生键寻址（见 {@link draftRowKeyOf}），终局清扫
 * 的防重摘要行以摘要自身作用域材料的派生键寻址（见 {@link tombstoneRowKeyOf}），
 * 三个键域结构互斥。域行保存带版本的序列化信封，业务载荷由持久化面逐行按版
 * 本严格解析：载荷损坏或版本未知、或行键与载荷意图 id 不一致的行留住原行、
 * 不进入账本（标记不可写）；草稿载荷行透传给草稿持久化面治理，操作面不告
 * 警、不建立墓碑；防重摘要行与派生行键一致的读回账本延续清扫后的不可逆同稿
 * 与键防重，载荷损坏或与行键不一致的摘要行走坏行隔离——判别只看载荷结构，
 * 不按键前缀，挪位行不因落键而逃出隔离；落键是摘要键域格式的坏行按实际行键
 * 上报账本，坏行材料对应的确认被精确拦截，清扫摘要也不得覆盖坏行原文。信封本身损坏或后端报告 `unknown-state` 时域打开整体失败，装配层停止
 * 创建与自动交付（付费事实不得 backup-and-skip 后当作不存在），普通会话不
 * 受影响。打开域之前先经文件写主凭据确立同根唯一写主：取得与自愈都在仅争用
 * 期间存在的独占接管锁内整段进行，发布在锁内进行、锁被占用时在锁外按文件身
 * 份兜底，放锁无法核实锁文件身份时残件滞留并原样报错，拿不到凭据的实例不
 * 得产生创建等副作用。接管锁残件一律不自动接管（移走再重建会在锁路径上留
 * 下第三者可趁虚进入临界区的空缺窗口），须人工确认后移除；凭据死残件在锁
 * 内直接删除自愈，不移动文件（移动会在凭据路径上留下同样的空缺窗口）。启
 * 动恢复逐条核对会话身份；轮询与交付的续跑由会话重新打开时的
 * `attachExecutor` 完成。
 * @module
 */
import { mkdir, open, readFile, stat, unlink } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { ImApi, ImSessionRecord } from '@deepseek-ai/dsh-im'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { defineDomain, domainTable, type Domain } from '@deepseek-ai/dsh-storage-domain'
import z from 'zod'
import { createDraftPersister, OPERATION_ENVELOPE_FORMAT, OPERATION_ENVELOPE_VERSION, isDraftPayloadOf, rowDigestOf, type DraftPersister, type OperationEnvelope } from './draft-store.ts'
import { draftIdentityOf, isolatedMessageKeyOf, isTombstonePayloadOf, isTombstoneRowKeyShapeOf, operationRecordSchema, operationTombstoneSchema, ownershipMatchesOf, tombstoneRowKeyOf, type IsolatedDraft, type IsolatedMessageKey, type OperationPersister, type OperationRecord, type OperationTombstone } from './operation-store.ts'

/** 存储域行的外层信封；内层业务载荷序列化在 `payload` 里，逐行再按版本解析。 */
export type { OperationEnvelope } from './draft-store.ts'

const operationEnvelopeSchema = z.object({
  format: z.literal(OPERATION_ENVELOPE_FORMAT),
  version: z.literal(OPERATION_ENVELOPE_VERSION),
  payload: z.string(),
})

/** 企业插件私有域：微信视频生成记录，初始版本 1。 */
export const weixinVideoDomain = defineDomain({
  name: 'yootun_weixin_video',
  version: 1,
  tables: { sessions: domainTable<string, OperationEnvelope>(operationEnvelopeSchema) },
})

/** 写主凭据文件名；固定于凭据目录下，同一主目录内全实例共享一把。 */
const LEASE_FILE_NAME = 'weixin-video-operations.writer'

/** 接管锁文件名；凭据文件名加固定后缀，仅临界区期间存在。 */
const TAKEOVER_LOCK_SUFFIX = '.lock'

/** 凭据死残件自愈的收敛轮次上限；轮次用尽仍拿不到即拒绝，不与未知状态的持有者继续竞争。 */
const ACQUIRE_ATTEMPTS = 4

/**
 * 判断一个进程 id 当前是否存活；探测失败一律按存活处理，从严不接管。
 * @param pid - 凭据记录的进程 id。
 * @returns 该 id 仍有进程可接收信号时为 true。
 */
function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error: unknown) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

/**
 * 生成记录的文件写主凭据：打开域之前以独占创建（`O_EXCL`）取得凭据文件并保持
 * 句柄，保证同一主目录内的多实例（同进程或跨进程）至多一个写主；拿不到凭据的
 * 实例必须拒绝创建等副作用。取得与自愈整段在独占接管锁内进行：锁文件以
 * `O_EXCL` 创建并记录持锁进程 id，只覆盖竞争窗口，临界区不被并发进入，其他
 * 实例在锁上或凭据上被拒绝（缺证保守停写）。锁残件一律不自动接管——「同步移
 * 走再重建」的核对与移走只在同进程内原子，跨进程可在预读与移走之间插入其他
 * 实例的重建，移走执行时路径已换成存活持有者的文件，放回之前锁路径空缺，第
 * 三者可在窗口内取得锁进入临界区，产生两个写主；因此锁文件已存在（含持有进
 * 程可证明已退出的残件、内容无效或空锁）时一律拒绝并停写，须人工确认持有者
 * 已退出后手动移除。凭据残件按既有要求自愈：凭据被占用时读取内容，持有进程
 * 可证明已退出（内容可信、pid 有效且探测不到存活）才在锁内直接删除并重建，
 * 全程不移动文件——移动同样会在凭据路径上留下第三者可趁虚创建凭据的空缺窗
 * 口；凭据内容活持或不可信（空、坏 JSON、无效 pid）时拒绝并停写待人工确认，
 * 绝不删除或覆盖其他实例的文件。凭据记录持有进程的 id，创建后立即写入，从不
 * 发布空凭据。释放的发布在接管锁内进行，锁被占用时在锁外兜底（本进程存活期
 * 间凭据 pid 一直为活，自愈者不会碰它）；兜底也无法移除时句柄与凭据一起保留
 * 并原样抛出，调用方可重试。{@link OperationWriterLease.verifyOwnership}
 * 供打开域前复核凭据未被移走。互斥范围是同一机器上的同一主目录：介质被该目
 * 录之外的路径共享时检测不到，pid 在本机内也可能在极小概率下被复用。
 */
export class OperationWriterLease {
  readonly #path: string
  readonly #lockPath: string
  #handle: FileHandle | undefined = undefined
  #releaseInFlight: Promise<void> | undefined = undefined

  /** 凭据文件的完整路径；告警与接管诊断使用。 */
  get path(): string {
    return this.#path
  }

  /**
   * @param home - 凭据目录；生产为 `$DSH_HOME`，同一部署的所有实例共享。
   */
  constructor(home: string) {
    this.#path = join(home, 'yootun', 'im', LEASE_FILE_NAME)
    this.#lockPath = `${this.#path}${TAKEOVER_LOCK_SUFFIX}`
  }

  /**
   * 取得写主凭据；已持有时幂等返回。整个「创建或自愈」序列在独占接管锁内进行，
   * 并发取得无法进入临界区。接管锁残件存在时一律拒绝（须人工确认移除）；凭据
   * 被存活实例占用或内容无法核实时抛错，调用方停止创建与自动交付；凭据残件
   * 确认持有进程已退出时在锁内直接删除自愈，有界轮次内收敛，轮次用尽仍拿不
   * 到即拒绝。
   * @returns nothing。
   * @throws 接管锁残件待人工确认、同根已有存活或无法核实的写主，或凭据文件无法创建时原样抛出。
   */
  async acquire(): Promise<void> {
    if (this.#handle !== undefined) return
    await mkdir(dirname(this.#path), { recursive: true, mode: 0o700 })
    // 有界轮次收敛「确证死残件删除 → 重新创建」的自愈；轮次用尽仍拿不到即拒绝，
    // 不与未知状态的持有者继续竞争。
    for (let attempt = 0; attempt < ACQUIRE_ATTEMPTS; attempt += 1) {
      const acquired = await this.#withTakeoverLock(async () => {
        const handle = await open(this.#path, 'wx', 0o600).catch((error: unknown) => {
          if ((error as NodeJS.ErrnoException).code === 'EEXIST') return undefined
          throw error
        })
        if (handle === undefined) {
          if (!await this.#claimOfExitedHolder(this.#path)) {
            throw new Error(`another yootun-im-weixin-video instance holds the operation writer lease (${basename(this.#path)}), or the lease file needs manual confirmation`)
          }
          // 持有进程确证已退出：独占锁内直接删除自愈，下一轮重建。不经移走——
          // 移动文件会在凭据路径上留下第三者可趁虚创建凭据的空缺窗口。
          await unlink(this.#path).catch((error: unknown) => {
            // 残件在核对后被移除时自愈仍然成立；其他删除失败原样暴露。
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
          })
          return false
        }
        try {
          await handle.writeFile(JSON.stringify({ pid: process.pid }), 'utf8')
        } catch (error: unknown) {
          // 发布失败先核对身份移除残留空凭据再关闭：句柄关闭后无法再核对自己，
          // 空凭据无法被自愈，会永久阻断后续实例。
          try {
            await this.#removeIfOwned(handle, this.#path)
          } finally {
            await handle.close()
          }
          throw error
        }
        this.#handle = handle
        return true
      })
      if (acquired) return
    }
    throw new Error(`could not recover the operation writer lease (${basename(this.#path)}) within the bounded attempts`)
  }

  /**
   * 复核凭据路径仍指向本实例持有的同一文件：接管竞态把本实例的凭据移走或覆盖
   * 时为 false，调用方必须释放凭据并停止创建等副作用。
   * @returns 路径与持有句柄指向同一文件时为 true。
   */
  async verifyOwnership(): Promise<boolean> {
    const handle = this.#handle
    if (handle === undefined) return false
    const current = await fileIdentityOf(this.#path)
    const mine = await fileIdentityOf(handle)
    return current !== undefined && mine !== undefined && current.dev === mine.dev && current.ino === mine.ino
  }

  /**
   * 释放写主凭据：发布在独占接管锁内进行，与并发取得互斥；同实例并发释放合并
   * 为同一次发布。接管锁被另一实例占用时在锁外兜底完成发布——本进程存活期间
   * 凭据 pid 一直为活，自愈者不会删除本凭据，设备号与 inode 核对保证不误删新
   * 持有者的文件。路径已消失（ENOENT）或易主（外部干预）时按已让位收场，原位
   * 其他实例的文件不动；路径无法核实身份（权限不足等）时不得当作已让位——凭
   * 据身份读不到会原样报错并保留凭据与句柄待重试，锁文件身份读不到会让残件滞
   * 留并原样报错，即使凭据已随锁内发布移除。兜底也无法移除凭据时句柄与凭据一
   * 起保留并原样抛出——不留「句柄已关闭而凭据滞留原位」的活凭据残局，调用方
   * 可重试释放。未持有时幂等返回。
   * @returns nothing。
   * @throws 凭据或接管锁的身份无法核实且兜底同样失败，或放锁失败留下须人工确
   *   认的锁残件时原样抛出。
   */
  async release(): Promise<void> {
    const handle = this.#handle
    if (handle === undefined) return
    if (this.#releaseInFlight !== undefined) return this.#releaseInFlight
    const pending = this.#releaseOnce(handle).finally(() => {
      this.#releaseInFlight = undefined
    })
    this.#releaseInFlight = pending
    return pending
  }

  /**
   * 一次完整的发布序列：锁内移除本实例凭据，锁被占用或锁内失败时锁外兜底；
   * 凭据已不在原位时按已让位收场，句柄仍随发布关闭。放锁无法核实锁文件身份
   * 时残件滞留须人工确认：即使凭据已发布也原样报错，锁残件不得无错误存在。
   */
  async #releaseOnce(handle: FileHandle): Promise<void> {
    let exitError: unknown
    try {
      const lock = await this.#enterTakeoverLock()
      try {
        await this.#removeIfOwned(handle, this.#path)
      } finally {
        exitError = await this.#exitTakeoverLock(lock).then(() => undefined, (error: unknown) => error)
      }
    } catch (lockError: unknown) {
      // 锁被占用（含残件待人工确认）或锁内发布失败：锁外兜底发布。凭据无法
      // 移除时句柄与凭据一起保留并原样抛出——不留「句柄已关闭而凭据滞留原
      // 位」的活凭据残局，调用方可重试释放。
      try {
        await this.#removeIfOwned(handle, this.#path)
      } catch (fallbackError: unknown) {
        void fallbackError
        throw lockError
      }
    }
    // 凭据已删除或已让位：发布收场，句柄随发布关闭。
    this.#handle = undefined
    await handle.close()
    if (exitError !== undefined) throw exitError
  }

  /**
   * 在独占接管锁内执行一段取得或自愈；锁只在争用期间存在。临界区失败时仍先
   * 尝试放锁；放锁失败保留残件——接管锁残件一律不自动接管，下一实例取得会被
   * 拒绝，须人工确认持有者已退出后移除。原始错误优先暴露；执行成功而放锁失败
   * 时错误原样暴露。
   */
  async #withTakeoverLock<T>(work: () => Promise<T>): Promise<T> {
    const lock = await this.#enterTakeoverLock()
    let outcome: T
    try {
      outcome = await work()
    } catch (error: unknown) {
      await this.#exitTakeoverLock(lock).catch(() => {
        // 放锁失败时保留残件：残件不自动接管，须人工确认后移除；原始错误优先暴露。
        return undefined
      })
      throw error
    }
    await this.#exitTakeoverLock(lock)
    return outcome
  }

  /**
   * 创建接管锁并记录持锁进程 id。锁文件已存在时一律拒绝，即使是持有进程可证明
   * 已退出的残件：自动移走再重建会在锁路径上留下空缺窗口，另一实例可在窗口内
   * 取得锁进入临界区，产生两个写主；残件须人工确认持有者已退出后手动移除。
   * @returns 持锁句柄；调用方经 {@link OperationWriterLease.#exitTakeoverLock} 释放。
   * @throws 锁文件已存在（残件待人工确认）或无法创建时原样抛出。
   */
  async #enterTakeoverLock(): Promise<FileHandle> {
    const lock = await open(this.#lockPath, 'wx', 0o600).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return undefined
      throw error
    })
    if (lock === undefined) {
      throw new Error(`a leftover takeover lock for the operation writer lease (${basename(this.#lockPath)}) needs manual removal before any instance may write`)
    }
    try {
      await lock.writeFile(JSON.stringify({ pid: process.pid }), 'utf8')
    } catch (error: unknown) {
      // 发布失败先核对身份移除残留锁再关闭：句柄关闭后无法再核对自己。
      try {
        await this.#removeIfOwned(lock, this.#lockPath)
      } finally {
        await lock.close()
      }
      throw error
    }
    return lock
  }

  /**
   * 退出接管锁：路径仍指向本实例锁时删除它；路径已消失或易主（外部干预）时按
   * 已让位收场，不删其他实例的文件。删除失败也要关闭持锁句柄，不留不可释放
   * 句柄。
   * @param lock - {@link OperationWriterLease.#enterTakeoverLock} 返回的持锁句柄。
   * @returns nothing。
   */
  async #exitTakeoverLock(lock: FileHandle): Promise<void> {
    try {
      await this.#removeIfOwned(lock, this.#lockPath)
    } finally {
      await lock.close()
    }
  }

  /**
   * 在路径仍指向持有句柄同一文件时删除它；路径缺失（ENOENT）或已易主时不动。
   * 路径无法核实身份（权限不足等）时不得当作已让位——按已让位收场会让滞留
   * 的凭据或锁残件无错误存在，后续实例永远无法重开。
   * @param handle - 本实例持有的句柄。
   * @param path - 该句柄对应的凭据或接管锁路径。
   * @returns 删除了本实例文件为 `removed`；路径已缺失或易主为 `not-mine`。
   * @throws 身份无法核实，或核对通过但删除失败（路径消失除外）时原样抛出。
   */
  async #removeIfOwned(handle: FileHandle, path: string): Promise<'removed' | 'not-mine'> {
    const current = await verifiedIdentityOf(path)
    const mine = await verifiedIdentityOf(handle)
    if (current === undefined || mine === undefined || current.dev !== mine.dev || current.ino !== mine.ino) return 'not-mine'
    await unlink(path).catch((error: unknown) => {
      // 文件在核对后被外部移除时释放仍然完成；其他删除失败原样暴露。
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    })
    return 'removed'
  }

  /**
   * 读取一个凭据或锁文件并判断其持有进程是否已退出；文件缺失、内容不完整、pid
   * 无效或不可核实一律按仍有存活持有者处理，宁可拒绝也不自愈。
   * @param file - 凭据路径。
   * @returns 内容可信且持有进程已退出时为 true。
   */
  async #claimOfExitedHolder(file: string): Promise<boolean> {
    const text = await readFile(file, 'utf8').catch(() => undefined)
    return text !== undefined && exitedHolderOf(text)
  }
}

/**
 * 读取一个文件或已打开句柄的身份（设备号与 inode）；任何读取失败都为
 * undefined。只用于失权复核：无法核实一律按不再持有处理，宁可停写。
 * @param target - 凭据路径或持有句柄。
 * @returns 文件身份，或 undefined。
 */
async function fileIdentityOf(target: FileHandle | string): Promise<{ dev: number; ino: number } | undefined> {
  return (typeof target === 'string' ? stat(target) : target.stat())
    .then(info => ({ dev: info.dev, ino: info.ino }), () => undefined)
}

/**
 * 读取一个文件或已打开句柄的身份，并区分「不存在」与「无法核实」：目标缺失
 * （ENOENT）为 undefined，其他读取失败原样抛出。移除前的身份核对必须用本函
 * 数——把无法核实（如权限不足）当作不存在会让释放把滞留的凭据或锁残件当成
 * 已让位而无错误收场，后续实例永远无法重开。
 * @param target - 凭据路径或持有句柄。
 * @returns 文件身份；目标不存在为 undefined。
 * @throws 读取失败且不是目标缺失时原样抛出。
 */
async function verifiedIdentityOf(target: FileHandle | string): Promise<{ dev: number; ino: number } | undefined> {
  return (typeof target === 'string' ? stat(target) : target.stat())
    .then(info => ({ dev: info.dev, ino: info.ino }), (error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    })
}

/**
 * 解析一个凭据文件的内容并判断其持有进程是否已退出；内容不完整、pid
 * 无效或不可核实一律按仍有存活持有者处理，宁可拒绝也不自愈。
 * @param text - 凭据文件的文本内容。
 * @returns 内容可信且持有进程已退出时为 true。
 */
function exitedHolderOf(text: string): boolean {
  try {
    const parsed: unknown = JSON.parse(text)
    const pid = isJsonObject(parsed) && typeof parsed.pid === 'number' ? parsed.pid : undefined
    // pid 缺失或无效（零、负数、非整数）都无法核实持有者：按仍在持有处理。
    return pid !== undefined && pid > 0 && Number.isInteger(pid) && !processAlive(pid)
  } catch {
    // 内容不完整时无法确认持有者已退出：按仍在持有处理。
    return false
  }
}

/** 判断一个值是否为普通对象。 */
function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 已打开的操作存储域装配：持久化面、域句柄与写主凭据由同一调用方持有释放。 */
export interface OpenedOperationDomain {
  /** 记录的持久化面。 */
  readonly persister: OperationPersister
  /** 草稿的持久化面；与操作面共用同一域、表、信封与写主凭据。 */
  readonly draftPersister: DraftPersister
  /** 已打开的域；调用方在排空写入后 `close()`。 */
  readonly domain: Domain<typeof weixinVideoDomain>
  /** 写主凭据；调用方在域关闭后 `release()`。 */
  readonly lease: OperationWriterLease
}

/** 打开操作存储域的可选参数。 */
export interface OperationDomainOptions {
  /** 写主凭据目录；缺省为 `$DSH_HOME`（生产介质默认同在该主目录下）。 */
  readonly leaseHome?: string
}

/**
 * 打开存储域并返回操作与草稿两个持久化面。先取得文件写主凭据再开域：同一
 * 主目录内的第二实例拿不到凭据即失败，由装配层拒绝创建等副作用；域打开失
 * 败时凭据随即释放，不阻塞下一个实例。调用方持有域句柄与凭据，并在 scope
 * 排空后按「排空两个持久化面的写入 → `close()` → `release()`」收场。操作
 * 面读入时逐行解析信封内的业务载荷：损坏或版本未知、或行键与载荷意图 id
 * 不一致的行被隔离（留住原行并告警，不进入账本也不被改写），能核实最小草
 * 稿身份的经 `isolatedDrafts`、能核实确认消息键的经 `isolatedMessageKeys`
 * 上报账本建立墓碑，其余行照常加载；草稿载荷行透传给草稿持久化面，操作面
 * 不告警、不建立墓碑；健康且与派生行键一致的清扫防重摘要行经 `loadTombstones`
 * 读回账本延续清除后的不可逆防重，载荷损坏或挪位的摘要行按坏行隔离，落键为
 * 摘要键域格式的坏行经 `isolatedTombstoneKeys` 按实际行键上报账本精确防重。
 * 草稿面按 `sessionId + generation`
 * 派生键读写草稿行，经 {@link OpenedOperationDomain.draftPersister} 供启动
 * 恢复与内容变更使用。
 * @param ctx - 持有 `storageDomain` 服务的宿主上下文。
 * @param options - 写主凭据目录等可选装配参数。
 * @returns 两个持久化面、已打开的域与写主凭据；被隔离的行经日志告警。
 * @throws 服务缺席、写主凭据被另一实例持有或锁残件待人工确认、取得后凭据被移走失权或域打开失败时原样抛出（`already-open` / `backend-not-found` / `invalid-record` / `version-mismatch`）。
 */
export async function openOperationPersister(ctx: Context, options: OperationDomainOptions = {}): Promise<OpenedOperationDomain> {
  const facility = ctx.get('storageDomain')
  if (facility === undefined) {
    throw new Error('yootun-im-weixin-video: the storageDomain service is not mounted; mount the storage domain facility first')
  }
  const lease = new OperationWriterLease(options.leaseHome ?? resolveDshHome())
  await lease.acquire()
  if (!await lease.verifyOwnership()) {
    // 接管竞态把本实例的凭据移走时不能确立唯一写主：释放并拒绝打开域。
    await lease.release()
    throw new Error(`the operation writer lease was displaced during acquisition (${basename(lease.path)})`)
  }
  let domain: Domain<typeof weixinVideoDomain>
  try {
    domain = await facility.open(weixinVideoDomain)
  } catch (error: unknown) {
    await lease.release()
    throw error
  }
  const table = domain.table('sessions')
  const draftPersister = createDraftPersister(ctx.logger, table)
  // 最近一次读入中被隔离坏行的最小草稿身份与确认消息键；账本据它们建立墓碑，
  // 防止同一确认在坏行待人工处置期间重新登记付费意图或把已消费的键移给另一稿。
  const isolated: IsolatedDraft[] = []
  const isolatedKeys: IsolatedMessageKey[] = []
  // 最近一次读入中坏摘要行的实际派生行键；坏行载荷声称的身份不可采信，账本按
  // 行键精确防重并阻止清扫摘要覆盖坏行原文。
  const isolatedTombstoneKeys: string[] = []
  // 最近一次读入中的健康清扫防重摘要；账本读入时装回内存，延续终局清除后的
  // 同稿与键防重到摘要保留期结束。
  const tombstones: OperationTombstone[] = []
  return {
    domain,
    lease,
    draftPersister,
    persister: {
      loadAll: async () => {
        const records: OperationRecord[] = []
        isolated.length = 0
        isolatedKeys.length = 0
        isolatedTombstoneKeys.length = 0
        tombstones.length = 0
        for (const [key, envelope] of table.entries()) {
          let raw: unknown
          try {
            raw = JSON.parse(envelope.payload)
          } catch {
            // 信封在原行保留；载荷不可解析即无身份可核实，只按行键摘要隔离报告。
            // 落在摘要键域的行按实际行键锚定防重材料：坏行待人工处置期间同材料
            // 确认不得重新登记，清扫摘要也不得覆盖原行。
            if (isTombstoneRowKeyShapeOf(key)) isolatedTombstoneKeys.push(key)
            ctx.logger.warn(`yootun-im-weixin-video: operation row ${rowDigestOf(key)} has an unparsable payload; the row is kept unwritable`)
            continue
          }
          const parsed = operationRecordSchema.safeParse(raw)
          if (!parsed.success) {
            if (isTombstonePayloadOf(raw)) {
              // 清扫防重摘要行：健康且与行键一致的载荷读回防重，不判为坏操作
              // 行、不告警。摘要行键由载荷的作用域材料派生：载荷校验通过而行
              // 键不一致的行是挪位或改写，按坏行隔离。载荷损坏或挪位的摘要行
              // 声称的身份不可采信，落键是摘要键域格式时按实际行键上报坏行键，
              // 同材料确认在坏行待人工处置期间不得重新登记；新格式摘要行不含
              // 明文身份，无身份可上报，原行保留待人工处置，清扫摘要不得覆盖。
              const tombstone = operationTombstoneSchema.safeParse(raw)
              if (tombstone.success) {
                if (tombstoneRowKeyOf(tombstone.data) === key) {
                  tombstones.push(tombstone.data)
                  continue
                }
                ctx.logger.warn(`yootun-im-weixin-video: tombstone row ${rowDigestOf(key)} carries a misattributed tombstone payload; the row is kept unwritable`)
                if (isTombstoneRowKeyShapeOf(key)) isolatedTombstoneKeys.push(key)
                continue
              }
              ctx.logger.warn(`yootun-im-weixin-video: tombstone row ${rowDigestOf(key)} failed payload validation; the row is kept unwritable`)
              if (isTombstoneRowKeyShapeOf(key)) isolatedTombstoneKeys.push(key)
              const draft = draftIdentityOf(raw)
              if (draft !== undefined) isolated.push(draft)
              const messageKey = isolatedMessageKeyOf(raw)
              if (messageKey !== undefined) isolatedKeys.push(messageKey)
              continue
            }
            // 草稿载荷行归草稿持久化面治理：操作面不告警、不建立墓碑。判别
            // 只看载荷结构，不看行键——挪到草稿键上的坏操作行仍走下方行键
            // 隔离，不得因落键被排除出稿号与确认键隔离。
            if (isDraftPayloadOf(raw)) continue
            ctx.logger.warn(`yootun-im-weixin-video: operation row ${rowDigestOf(key)} failed payload validation; the row is kept unwritable`)
            const draft = draftIdentityOf(raw)
            if (draft !== undefined) isolated.push(draft)
            const messageKey = isolatedMessageKeyOf(raw)
            if (messageKey !== undefined) isolatedKeys.push(messageKey)
            continue
          }
          if (parsed.data.operationId !== key) {
            // 行键是写回的唯一寻址依据：键与载荷意图 id 不一致的行可能是换键
            // 复制或中断改写，采信它会让同一意图被另一行的内容覆盖。键不一致
            // 时无法核实哪个才是真实意图 id，告警只带行键摘要，不报行键与载
            // 荷声称的意图 id。载荷已通过校验，其草稿身份与确认键可信：稿 id
            // 可核实则墓碑只隔离该稿、不误拦另一稿，确认键不得移给另一稿或另
            // 一版本。行键即使是草稿键也不豁免本隔离——坏操作行的归属事实不
            // 随落键改变。
            ctx.logger.warn(`yootun-im-weixin-video: operation row ${rowDigestOf(key)} carries a misattributed operation payload; the row is kept unwritable`)
            isolated.push(parsed.data.draftId === undefined
              ? { sessionId: parsed.data.sessionId, generation: parsed.data.generation, revision: parsed.data.revision }
              : { sessionId: parsed.data.sessionId, generation: parsed.data.generation, revision: parsed.data.revision, draftId: parsed.data.draftId })
            isolatedKeys.push({ sessionId: parsed.data.sessionId, generation: parsed.data.generation, confirmationMessageKey: parsed.data.confirmationMessageKey })
            continue
          }
          records.push(parsed.data)
        }
        return records
      },
      isolatedDrafts: () => isolated,
      isolatedMessageKeys: () => isolatedKeys,
      isolatedTombstoneKeys: () => isolatedTombstoneKeys,
      loadTombstones: async () => tombstones,
      putTombstone: async tombstone => {
        const envelope: OperationEnvelope = { format: OPERATION_ENVELOPE_FORMAT, version: OPERATION_ENVELOPE_VERSION, payload: JSON.stringify(tombstone) }
        await table.put(tombstoneRowKeyOf(tombstone), envelope)
      },
      put: async record => {
        const envelope: OperationEnvelope = { format: OPERATION_ENVELOPE_FORMAT, version: OPERATION_ENVELOPE_VERSION, payload: JSON.stringify(record) }
        await table.put(record.operationId, envelope)
      },
      remove: async operationId => { await table.delete(operationId) },
    },
  }
}

/** 启动恢复的宿主依赖。 */
export interface RecoveryOptions {
  /** 根级 IM 服务；会话身份经它核对。 */
  readonly im: ImApi
  /** 已读入记录的意图账本。 */
  readonly records: readonly OperationRecord[]
  /** 专用 preset id；非本预设的会话不续跑。 */
  readonly agentPreset: string
  /** 可注入告警日志。 */
  readonly logger?: { warn(message: string): void }
}

/** 一条记录的身份核对结论；`retired` 只停止自动动作，记录保留供人工核对。 */
export type RecoveryVerdict = 'resumable' | 'retired'

/** 主绑定聊天键的机器人段前缀；与 tools.ts 的机器人解析同口径。 */
const WEIXIN_CHAT_BOT_PREFIX = 'weixin:'

/**
 * 从唯一可写主绑定聊天键解析机器人 id：`weixin:<botId>|<chatId>` 的 botId 段。
 * 键不含该前缀时解析不出机器人，按不一致处置。
 * @param chat - 主绑定聊天键。
 * @returns 机器人 id；无法解析时为 undefined。
 */
function writableHomeBotIdOf(chat: string): string | undefined {
  const bot = chat.split('|')[0] ?? ''
  return bot.startsWith(WEIXIN_CHAT_BOT_PREFIX) ? bot.slice(WEIXIN_CHAT_BOT_PREFIX.length) : undefined
}

/**
 * 逐条核对一条持久化记录的会话身份：原会话仍在、返回记录仍是原会话本身、代次
 * 一致、仍是本预设、存在与受理时一致且唯一的可写主绑定聊天、该聊天解析出的
 * 机器人与记录机器人一致、且记录带有受理时固化的归属材料并逐项一致，才可续
 * 跑；换代、换绑、退役、改预设、换机器人、主聊天不可写、多条可写主并存、归
 * 属材料漂移或缺席归属依据的旧行一律停止自动投递——旧行保留供人工核对，不
 * 自动查证或自动补全身份，也不借当前会话身份补全。不给新用户发旧任务说明。
 * 链式解析借到的父记录（返回的会话 id 与记录不一致）一律按退役处理，不允许
 * 沿会话链借用身份。
 * @param record - 持久化记录。
 * @param session - 当前会话记录；会话已退役时为 undefined。
 * @param agentPreset - 专用 preset id；缺席时只核对代次与可写主聊天。
 * @returns 该记录的核对结论。
 */
export function recoveryVerdictOf(record: OperationRecord, session: ImSessionRecord | undefined, agentPreset?: string): RecoveryVerdict {
  const homes = session?.bindings.filter(binding => binding.home === true && binding.writable) ?? []
  const home = homes.length === 1 ? homes[0] : undefined
  const resumable = session !== undefined
    && String(session.sessionId) === record.sessionId
    && session.generation === record.generation
    && (agentPreset === undefined || session.composition.agentPreset === agentPreset)
    && home !== undefined
    && home.chat === record.homeChat
    && writableHomeBotIdOf(home.chat) === record.botId
    && record.ownership !== undefined
    && ownershipMatchesOf(record.ownership, session)
  return resumable ? 'resumable' : 'retired'
}

/**
 * 逐条核对持久化记录的会话身份并汇总结论；恢复裁决经 `recoveryVerdictOf` 与
 * 会话续跑共用同一规则。会话按原 id 精确读取（`sessions.get`），不沿会话链
 * 借用父记录。
 * @param options - IM 服务、账本记录与专用 preset。
 * @returns 每条记录的核对结论。
 */
export function verdictsOf(options: RecoveryOptions): ReadonlyMap<string, RecoveryVerdict> {
  const verdicts = new Map<string, RecoveryVerdict>()
  for (const record of options.records) {
    const verdict = recoveryVerdictOf(record, options.im.sessions.get(record.sessionId), options.agentPreset)
    verdicts.set(record.operationId, verdict)
    if (verdict === 'retired') {
      options.logger?.warn(`yootun-im-weixin-video: operation ${record.operationId} retired on recovery; session identity changed`)
    }
  }
  return verdicts
}
