/**
 * 员工根的跨进程单写者锁（实施单 §3.6）：同一数据根可能由 Web/桌面多进程
 * 打开，根队列只保证进程内串行；本模块用同目录唯一临时文件 + `link()` 原子
 * 占名实现互斥——占名前内容已写好（无空文件窗口），`link` 的 `EEXIST` 表示
 * 锁被持有。接管只在锁内持有者可验证死亡时发生：`/proc/<pid>/stat` 的
 * starttime 精确比对（防 PID 复用误判），`/proc` 读取仅 ENOENT 视为已死，
 * 其余读取失败按存活保守处理；无 `/proc` 平台退化为 `kill(pid, 0)` 存活
 * 探测（对存活进程绝不误判死亡，PID 复用时保守拒绝）。
 *
 * 接管不做「检查后删除」：判定死锁后先 `rename()` 把锁原子挪到唯一接管名
 * （认领），再读认领物内容确认仍是死锁才删除。认领物从挪离 `lockPath` 起
 * 名字唯一且协议参与者不重写，其内容在处理期间不变——删除的永远是已验明
 * 无主的私有认领物，而非公共 `lockPath` 上的流动对象；检查与认领之间锁被
 * 并发换新（如另一接管者抢先占名）时，认领到的活锁被原样 `link` 归还，
 * 绝不删除。释放同走认领式：挪下的锁验明是自己才删，挪到他人锁原样归还。
 *
 * 活持有者与损坏锁文件一律 `CREATIVE_STORE_BUSY`：不按时间删锁、不覆盖、
 * 不强抢、不代他者删锁。
 *
 * 认领流程因持有进程崩溃而中断时，认领物滞留为 `.writer-takeover-*` 悬挂
 * 文件；占名成功的自证统一恢复：悬挂的活锁副本全量检查——自己的副本直接
 * 复位回 `lockPath` 重新持有（绝不让位，让位即把自己的占有权让给自己），
 * 他人的活锁副本先撤自己的占名再复位（未复位即不确认持有，防止与悬挂锁
 * 的原持有者双写）。他人的活锁检查不受清理上限约束（跳过即双写）；死垃
 * 圾（死锁悬挂副本与死亡进程 staging）清理有界，活者的临时文件绝不删除。
 * @module
 */
import { existsSync, readFileSync } from 'node:fs'
import { link, open, readFile, readdir, rename, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { CreativeStoreError, ioErrorDetails } from './errors.ts'

/** One held writer lock: `release` 是唯一的放弃方式（幂等；不代他人删锁）。 */
export interface WriterLockHandle {
  /** The lock file path this handle holds. */
  readonly lockPath: string
  /** 放弃持有：认领式删除自己的锁；已被悬挂接管挪走时在悬挂物中回收副本。 */
  release(): Promise<void>
}

/** `acquireWriterLock` 的可选编排点：供测试在接管判定后暂停进程做确定性竞态回归。 */
export interface AcquireWriterLockOptions {
  /**
   * 锁内持有者被判定死亡之后、认领动作之前 await。产品调用不传，行为
   * 与无此选项完全一致。
   */
  readonly onDeadHolderConfirmed?: () => Promise<void>
  /**
   * 占名成功之后、自证恢复之前 await。产品调用不传，行为与无此选项完全
   * 一致。
   */
  readonly onNameClaimed?: () => Promise<void>
}

/** Lock file content（写入于占名之前，接管判定与读回自证都依赖它）。 */
interface LockPayload {
  readonly version: number
  readonly pid: number
  readonly pidStart: string | null
  readonly acquiredAt: string
}

const LOCK_VERSION = 1
/** 接管重试上限：认领归还、悬挂复位与并发竞争的重试都计入预算，耗尽即 BUSY。 */
const ACQUIRE_ATTEMPTS = 5
/** 占名前的 staging 文件前缀（全名 `.writer-<pid>-<随机段>.lock`）。 */
const STAGING_PREFIX = '.writer-'
/** 接管/释放共用的认领名前缀；中断后滞留为悬挂物，由占名自证统一恢复。 */
const TAKEOVER_PREFIX = '.writer-takeover-'
/** 每轮自证最多清理的死垃圾（死亡进程 staging 与死锁悬挂副本）数量。 */
const MAX_RESIDUE_RECOVERED = 8
/** `/proc` starttime 的形状：纯数字段（时钟滴答计数值），上限 20 位。 */
const PID_START_PATTERN = /^\d{1,20}$/

/** `/proc` starttime 是否可用（Linux；其他平台退化为存活探测）。 */
export function hasProcPidStart(): boolean {
  return existsSync('/proc/self/stat')
}

/**
 * 本进程的 `/proc` starttime（时钟无关的进程身份段）；无 `/proc` 平台为 null。
 * 供诊断与测试构造锁载荷，不读任何敏感信息。
 */
export function currentPidStart(): string | null {
  if (!hasProcPidStart()) return null
  const stat = readFileSync(`/proc/${process.pid}/stat`, 'utf8')
  // comm 字段可能含括号与空格：取最后一个 `)` 之后，字段 3（state）起算，
  // starttime 是第 22 字段，即切片后的第 19 个。
  const afterComm = stat.slice(stat.lastIndexOf(')') + 2)
  return afterComm.split(' ')[19] ?? null
}

/** 锁载荷里的持有者在当前机器上是否可验证存活；无法判定时按存活处理。 */
function holderAlive(pid: number, pidStart: string | null): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  if (hasProcPidStart() && pidStart !== null) {
    let stat: string
    try {
      stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
    } catch (error: unknown) {
      // 仅 ENOENT（进程已终止且被 reap）能证明死亡；权限、挂载等其余读取
      // 失败无法证明，按存活保守处理，绝不误判死亡。
      return (error as NodeJS.ErrnoException).code !== 'ENOENT'
    }
    const afterComm = stat.slice(stat.lastIndexOf(')') + 2)
    return afterComm.split(' ')[19] === pidStart
  }
  try {
    process.kill(pid, 0)
    return true
  } catch (error: unknown) {
    // ESRCH 即不存在；EPERM 等其他错误按存活保守处理，绝不误判死亡。
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

function busy(message: string): CreativeStoreError {
  return new CreativeStoreError('CREATIVE_STORE_BUSY', message)
}

/** 逐字段校验锁载荷；pidStart 须为数字段或 null，不满足形状返回 null。 */
function asLockPayload(value: unknown): LockPayload | null {
  if (typeof value !== 'object' || value === null) return null
  const record = value as Record<string, unknown>
  if (record.version !== LOCK_VERSION) return null
  if (typeof record.pid !== 'number' || !Number.isInteger(record.pid) || record.pid <= 0) return null
  if (record.pidStart !== null && (typeof record.pidStart !== 'string' || !PID_START_PATTERN.test(record.pidStart))) return null
  if (typeof record.acquiredAt !== 'string') return null
  return { version: LOCK_VERSION, pid: record.pid, pidStart: record.pidStart, acquiredAt: record.acquiredAt }
}

/** 从锁载荷文件读取持有者身份；读失败或形状非法返回 null（保守，不判定）。 */
async function readLockPayload(path: string): Promise<LockPayload | null> {
  try {
    const record: unknown = JSON.parse(await readFile(path, 'utf8'))
    return asLockPayload(record)
  } catch (_unreadable: unknown) {
    return null
  }
}

/** 载荷是否与自己的完全一致（pid、pidStart、acquiredAt 三元组即持有身份）。 */
function isOwnPayload(holder: LockPayload | null, payload: LockPayload): boolean {
  return holder !== null && holder.pid === payload.pid && holder.pidStart === payload.pidStart && holder.acquiredAt === payload.acquiredAt
}

/** 读取锁文件并归类持有者：alive / dead（含被释放） / unprovable（损坏或不完整）。 */
async function inspectHolder(lockPath: string): Promise<'alive' | 'dead' | 'unprovable'> {
  let raw: string
  try {
    raw = await readFile(lockPath, 'utf8')
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'dead'
    return 'unprovable'
  }
  let payload: LockPayload
  try {
    const record: unknown = JSON.parse(raw)
    const parsed = asLockPayload(record)
    if (parsed === null) return 'unprovable'
    payload = parsed
  } catch (_malformed: unknown) {
    // 半截或非 JSON 的锁文件无法证明持有者状态：按 BUSY 保留现场，不接管。
    return 'unprovable'
  }
  return holderAlive(payload.pid, payload.pidStart) ? 'alive' : 'dead'
}

/** 锁文件当前内容是否精确等于自己写入的载荷（占名后的纵深自证）。 */
async function isOwnLock(lockPath: string, payload: LockPayload): Promise<boolean> {
  return isOwnPayload(await readLockPayload(lockPath), payload)
}

async function removeQuietly(path: string): Promise<void> {
  try {
    await unlink(path)
  } catch (_gone: unknown) {
    // 竞争中被他人移除的文件无需清理；ENOENT 即清理目标已达成。
  }
}

/** 认领死锁的结论：removed=认领物已收尾，可重新占名；lost=认领时锁已不在；yielded=归还竞争失败，悬挂待复位。 */
type ClaimResult = 'removed' | 'lost' | 'yielded'

/**
 * 把判定为死锁的 `lockPath` 原子挪到唯一接管名（认领）后重验内容：仍是
 * 死锁（无主）才删除认领物。挪到的若是活锁（判定与认领之间被并发接管换
 * 锁）则原样 `link` 归还，绝不删除；归还竞争失败时悬挂，交由占名自证
 * 复位。
 */
async function claimDeadLock(dir: string, lockPath: string): Promise<ClaimResult> {
  const transit = join(dir, `${TAKEOVER_PREFIX}${process.pid}-${randomUUID().slice(0, 8)}.lock`)
  try {
    await rename(lockPath, transit)
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'lost'
    throw new CreativeStoreError('CREATIVE_STORE_IO', 'writer lock takeover rename failed', ioErrorDetails(error))
  }
  const holder = await readLockPayload(transit)
  if (holder !== null && !holderAlive(holder.pid, holder.pidStart)) {
    // 认领物仍是死锁（无主）：删除。并发清理者抢先删除时 ENOENT 即已达成。
    await removeQuietly(transit)
    return 'removed'
  }
  // 活锁或不可判定的锁：不是死锁就不删，原样归还；源被并发恢复者收尾时
  // ENOENT 等价于已归还。
  try {
    await link(transit, lockPath)
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return 'yielded'
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'removed'
    throw new CreativeStoreError('CREATIVE_STORE_IO', 'writer lock takeover restore failed', ioErrorDetails(error))
  }
  await removeQuietly(transit)
  return 'removed'
}

/**
 * 在悬挂物中找回并删除自己的锁副本（锁被悬挂接管挪走后的释放收尾）。删除
 * 采用认领式：`rename` 到唯一名后校验内容确实是自己；挪到的不是自己的残留
 * 则原样放回悬挂名，交由占名自证复位。
 */
async function reclaimOwnResidue(dir: string, payload: LockPayload): Promise<void> {
  let names: string[]
  try {
    names = (await readdir(dir)).filter((name) => name.startsWith(TAKEOVER_PREFIX)).sort()
  } catch (_unreadable: unknown) {
    // 目录不可读：无可回收的悬挂副本，锁已不在 lockPath 上。
    return
  }
  for (const name of names.slice(0, MAX_RESIDUE_RECOVERED)) {
    const path = join(dir, name)
    const transit = join(dir, `${TAKEOVER_PREFIX}${process.pid}-${randomUUID().slice(0, 8)}.lock`)
    try {
      await rename(path, transit)
    } catch (_gone: unknown) {
      // 已被占名自证、原认领者或其他恢复者收尾。
      continue
    }
    if (isOwnPayload(await readLockPayload(transit), payload)) {
      await removeQuietly(transit)
      return
    }
    // 不是自己的残留：原样放回（唯一悬挂名空出后 rename 回去不会冲突）。
    try {
      await rename(transit, path)
    } catch (_raced: unknown) {
      // 放回失败时残留仍可被占名自证复位；不代他者删锁。
    }
  }
}

/**
 * 占名后的自证前半：处理目录内的认领悬挂物与死亡进程的 staging 残留。
 * 返回 true 表示因悬挂活锁撤出了自己的占名，调用方须重新竞争占名。
 *
 * 活锁协议全量检查：他人的活锁必须发现并让位（跳过即与悬挂锁的原持有者
 * 双写），自己的悬挂副本是并发认领挪走的锁本体，复位即重新持有，绝不让
 * 位——让位会把占有权让给自己，重新竞争时被自己复位回 lockPath 的锁判
 * BUSY，两个接管者在窗口内互踩即无人持有。两者都不受清理上限约束。只有
 * 死垃圾（死锁悬挂副本与死亡进程 staging）清理有界，不随垃圾增长；活者
 * 的临时文件绝不删除。
 */
async function recoverResidue(dir: string, lockPath: string, payload: LockPayload): Promise<boolean> {
  let names: string[]
  try {
    names = (await readdir(dir)).filter((name) => name.startsWith(STAGING_PREFIX)).sort()
  } catch (_unreadable: unknown) {
    // 目录不可读时跳过残留恢复；自证后半的读回校验仍保护互斥。
    return false
  }
  // 活锁协议段（全量）：悬挂物里的活锁逐个处置。
  let yielded = false
  for (const name of names) {
    if (!name.startsWith(TAKEOVER_PREFIX)) continue
    const path = join(dir, name)
    const holder = await readLockPayload(path)
    if (holder === null) continue
    // 自己锁的悬挂副本：lockPath 已有自己的占名锁时副本冗余（删除），被
    // 认领者挪空时复位即重新持有；两种细分都不让位。
    if (isOwnPayload(holder, payload)) {
      try {
        await link(path, lockPath)
      } catch (error: unknown) {
        const code = (error as NodeJS.ErrnoException).code
        if (code === 'ENOENT') continue
        if (code !== 'EEXIST') {
          throw new CreativeStoreError('CREATIVE_STORE_IO', 'writer lock takeover residue restore failed', ioErrorDetails(error))
        }
      }
      await removeQuietly(path)
      continue
    }
    if (!holderAlive(holder.pid, holder.pidStart)) continue
    // 他人的活锁悬挂：先撤自己的占名再复位；未复位不确认持有，防止与
    // 悬挂锁的原持有者双写。复位竞争失败时悬挂物交给对方收尾。
    if (!yielded) {
      yielded = true
      await removeQuietly(lockPath)
    }
    try {
      await link(path, lockPath)
    } catch (error: unknown) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'EEXIST' || code === 'ENOENT') continue
      throw new CreativeStoreError('CREATIVE_STORE_IO', 'writer lock takeover residue restore failed', ioErrorDetails(error))
    }
    await removeQuietly(path)
  }
  // 死垃圾清理段（有界）：死锁悬挂副本与死亡进程 staging 直接清理；活者
  // 的绝不删除。
  let cleaned = 0
  for (const name of names) {
    if (cleaned >= MAX_RESIDUE_RECOVERED) break
    const holder = await readLockPayload(join(dir, name))
    if (holder === null) continue
    if (!holderAlive(holder.pid, holder.pidStart)) {
      await removeQuietly(join(dir, name))
      cleaned += 1
    }
  }
  return yielded
}

/**
 * 认领式释放：lockPath 上是自己的锁就挪下删除；挪下的不是自己（悬挂复位
 * 并发删走认领物等竞态）则原样归还；lockPath 已空时在悬挂物中回收自己的
 * 副本。悬挂复位可能把副本送回 lockPath，循环至确认 lockPath 无自己的锁。
 */
async function releaseWriterLock(lockPath: string, payload: LockPayload): Promise<void> {
  const dir = dirname(lockPath)
  for (let guard = 0; guard < 3; guard += 1) {
    if (!isOwnPayload(await readLockPayload(lockPath), payload)) {
      await reclaimOwnResidue(dir, payload)
      return
    }
    const transit = join(dir, `${TAKEOVER_PREFIX}${process.pid}-${randomUUID().slice(0, 8)}.lock`)
    try {
      await rename(lockPath, transit)
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw new CreativeStoreError('CREATIVE_STORE_IO', 'writer lock release rename failed', ioErrorDetails(error))
      }
      // lockPath 已不在：悬挂物里可能有自己的副本，回收后确认收尾。
      await reclaimOwnResidue(dir, payload)
      continue
    }
    if (isOwnPayload(await readLockPayload(transit), payload)) {
      // 自己的锁：删除即释放。被并发复位者抢先收尾（ENOENT）时下一轮循环
      // 会在 lockPath 上再认领删除。
      await removeQuietly(transit)
      continue
    }
    // 挪到的不是自己的锁：原样归还，不代他者删锁。
    try {
      await link(transit, lockPath)
    } catch (error: unknown) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'EEXIST') {
        // 归还竞争失败：自己的锁已在悬挂物中，回收副本后收尾。
        await reclaimOwnResidue(dir, payload)
        continue
      }
      if (code === 'ENOENT') continue
      throw new CreativeStoreError('CREATIVE_STORE_IO', 'writer lock release restore failed', ioErrorDetails(error))
    }
    await removeQuietly(transit)
  }
}

/**
 * 取得 `lockPath` 上的单写者锁；已被活持有者占用、锁文件损坏或竞争预算
 * 耗尽时抛 `CREATIVE_STORE_BUSY`。持有者崩溃后的锁文件残留经可验证死亡
 * 认领接管；接管与释放的全部删除都作用于认领物，不破坏并发换上的锁。
 * @param lockPath - the lock file path（须在员工根内）。
 * @param options - 可选编排点（测试确定性竞态回归），产品路径不传。
 * @returns the held lock handle.
 */
export async function acquireWriterLock(lockPath: string, options: AcquireWriterLockOptions = {}): Promise<WriterLockHandle> {
  const dir = dirname(lockPath)
  const payload: LockPayload = {
    version: LOCK_VERSION,
    pid: process.pid,
    pidStart: currentPidStart(),
    acquiredAt: new Date().toISOString(),
  }
  for (let attempt = 0; attempt < ACQUIRE_ATTEMPTS; attempt += 1) {
    const staging = join(dir, `${STAGING_PREFIX}${process.pid}-${randomUUID().slice(0, 8)}.lock`)
    let handle: Awaited<ReturnType<typeof open>>
    try {
      handle = await open(staging, 'wx', 0o600)
    } catch (error: unknown) {
      throw new CreativeStoreError('CREATIVE_STORE_IO', 'writer lock staging failed', ioErrorDetails(error))
    }
    try {
      await handle.writeFile(`${JSON.stringify(payload)}\n`, { encoding: 'utf8' })
    } finally {
      await handle.close()
    }
    try {
      await link(staging, lockPath)
    } catch (error: unknown) {
      await removeQuietly(staging)
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw new CreativeStoreError('CREATIVE_STORE_IO', 'writer lock link failed', ioErrorDetails(error))
      }
      const verdict = await inspectHolder(lockPath)
      if (verdict === 'alive') throw busy('another writer holds the gallery lock')
      if (verdict === 'unprovable') throw busy('the existing gallery lock cannot be proven stale')
      // 死持有者：认领（原子挪走）后重验再删，不做检查后删除。
      if (options.onDeadHolderConfirmed !== undefined) await options.onDeadHolderConfirmed()
      const claimed = await claimDeadLock(dir, lockPath)
      // lost（他人已挪走/释放）与 removed（死锁已删）都重新占名竞争。
      if (claimed === 'yielded') throw busy('a concurrent lock takeover is in transit')
      continue
    }
    await removeQuietly(staging)
    if (options.onNameClaimed !== undefined) await options.onNameClaimed()
    // 占名自证：先恢复残留（悬挂活锁未复位即让位重试），再读回校验（纵深）。
    if (await recoverResidue(dir, lockPath, payload)) continue
    if (!await isOwnLock(lockPath, payload)) {
      // 读回不是自己：接管竞态中锁已易主，自己从未真正持有，直接 BUSY（期间无任何写动作）。
      throw busy('the writer lock changed hands during acquisition')
    }
    let released = false
    return {
      lockPath,
      release: async () => {
        if (released) return
        released = true
        await releaseWriterLock(lockPath, payload)
      },
    }
  }
  throw busy('the writer lock is contended; no writer slot could be proven free')
}
