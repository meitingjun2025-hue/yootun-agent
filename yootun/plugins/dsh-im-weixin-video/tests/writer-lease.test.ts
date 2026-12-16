/**
 * 写主凭据的跨进程原子排他:取得与自愈都在仅争用期间存在的独占接管锁内进行,
 * 并发取得进不了接管窗口,至多一个实例成为写主且持有者不失权;接管锁永不自动
 * 接管——同步移走再重建会在锁路径上留下空缺窗口,第三者可在窗口内取得锁进入
 * 临界区产生双写主,故锁残件(含可证明死 pid、无效或空锁)一律停写并需人工确认;
 * 凭据死残件在独占锁内直接删除自愈,不移动任何文件(移动会在凭据路径上留下同样
 * 的空缺窗口),活凭据或无法核实的凭据(含无效 PID)一律保守拒绝;发布失败移除
 * 残留空凭据,释放撞上锁占用时在锁外兜底完成,删除失败则句柄与凭据一起保留可
 * 重试。
 * 运行:`pnpm --filter @yootun/dsh-im-weixin-video test`。
 */
import assert from 'node:assert/strict'
import fsSync, { existsSync, renameSync, type PathLike, type StatOptions } from 'node:fs'
import fsDefault, { mkdir, mkdtemp, open, readdir, readFile, rename, rm, stat, unlink, writeFile, type FileHandle } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { OperationWriterLease } from '../src/recovery.ts'

/** 凭据目录内的凭据文件路径;文件名与 recovery.ts 的固定常量一致。 */
function leasePathOf(home: string): string {
  return join(home, 'yootun', 'im', 'weixin-video-operations.writer')
}

/** 凭据文件旁的接管锁路径;仅取得、自愈与发布的临界区期间存在。 */
function lockPathOf(home: string): string {
  return `${leasePathOf(home)}.lock`
}

/** 一个必然不存在的进程 id;残件「死持有者」的样本。 */
const EXITED_PID = 999_999_999

/** 解析一个凭据或锁残件文本里记录的持有进程 id;不可解析为 undefined。 */
function heldPidOf(text: string): number | undefined {
  try {
    const parsed: unknown = JSON.parse(text)
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) && typeof (parsed as Record<string, unknown>).pid === 'number'
      ? (parsed as Record<string, unknown>).pid as number
      : undefined
  } catch {
    return undefined
  }
}

/**
 * node:fs/promises 的可补丁面:recovery.ts 的命名导出经 default 对象拦截,
 * 修改后用 syncBuiltinESMExports 同步到命名导出。
 */
const patchable = fsDefault as {
  open: typeof open
  unlink: typeof unlink
  stat: typeof stat
}

/**
 * node:fs 的可补丁面:recovery.ts 的同步命名导出经 default 对象拦截,修改后
 * 用 syncBuiltinESMExports 同步到命名导出。
 */
const patchableSync = fsSync as {
  renameSync: typeof renameSync
}

/** 记录一次死残件删除发生时的接管锁状态;自愈必须在锁内进行。 */
interface UnlinkObservation {
  /** 被删除的路径。 */
  path: string
  /** 删除发生时接管锁路径是否已有文件。 */
  lockPresent: boolean
  /** 删除发生时接管锁记录的进程 id;锁文件缺失或不可解析为 undefined。 */
  lockPid: number | undefined
}

/**
 * 给一个已打开的句柄套转发代理:替换属性返回调用方给出的值,其余方法以真实
 * 句柄为接收者转发,避免经代理重入拦截。
 */
function redirectHandle(handle: FileHandle, redirect: (property: string | symbol) => unknown): FileHandle {
  return new Proxy(handle, {
    get(target, property) {
      const overridden = redirect(property)
      if (overridden !== undefined) return overridden
      const value: unknown = Reflect.get(target, property, target)
      if (typeof value !== 'function') return value
      return (...args: readonly unknown[]) => (value as (...callArgs: unknown[]) => unknown).apply(target, [...args])
    },
  })
}

/** 取得并复核一个实例是否真正持有凭据;取得被拒或复核失败都记为 false。 */
async function outcomeOf(lease: OperationWriterLease): Promise<boolean> {
  try {
    await lease.acquire()
    return await lease.verifyOwnership()
  } catch {
    return false
  }
}

/** 建一个空的凭据目录(含 yootun/im 层级)。 */
async function makeLeaseHome(): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), 'weixin-video-writer-lease-'))
  await mkdir(dirname(leasePathOf(home)), { recursive: true })
  return home
}

/**
 * 构造仅对 faultPath 生效的 stat 故障替身:复现「路径仍在原位但身份读取被拒
 * (EACCES)」——与 ENOENT(确实不存在)不同的无法核实场景。
 */
function statFaultOf(faultPath: string, realStat: typeof stat, message: string): typeof stat {
  return ((path: PathLike, opts?: StatOptions) => {
    if (path === faultPath) throw Object.assign(new Error(message), { code: 'EACCES' })
    return realStat(path, opts)
  }) as typeof stat
}

test('接管锁残件存在时一律停写需人工确认,不做自动接管', async () => {
  const home = await makeLeaseHome()
  const leasePath = leasePathOf(home)
  const lockPath = lockPathOf(home)
  try {
    // 死持有者的锁残件与陈旧凭据:锁残件的自动移走再重建会在锁路径上留下空缺
    // 窗口,第三者可在窗口内取得锁进入临界区产生双写主,故一律停写待人工确认。
    await writeFile(leasePath, JSON.stringify({ pid: EXITED_PID }), 'utf8')
    await writeFile(lockPath, JSON.stringify({ pid: EXITED_PID }), 'utf8')
    const first = new OperationWriterLease(home)
    const second = new OperationWriterLease(home)
    await assert.rejects(() => first.acquire(), /writer lease/, '死 pid 的锁残件也不得自动接管')
    await assert.rejects(() => second.acquire(), /writer lease/, '并发申请者同样停写')
    assert.equal(existsSync(lockPath), true, '锁残件保持原样,待人工确认后移除')
    assert.equal(existsSync(leasePath), true, '凭据残件保持原样,锁占用期间不自愈')
    const names = await readdir(dirname(leasePath))
    assert.ok(!names.some(name => name.includes('.stale')), '不得生成移走残件')
    // 不可信内容的锁残件(无效 pid、坏 JSON、空文件)同样停写,不因内容而区别对待。
    for (const [label, text] of [['invalid pid', JSON.stringify({ pid: 0 })], ['bad json', 'not-json'], ['empty', '']] as const) {
      await writeFile(lockPath, text, 'utf8')
      const lease = new OperationWriterLease(home)
      await assert.rejects(() => lease.acquire(), /writer lease/, `不可信锁残件(${label})不得被接管`)
      await rm(lockPath, { force: true })
    }
    // 人工移除锁残件后,凭据死残件按既有要求自愈,目录恢复可写。
    const next = new OperationWriterLease(home)
    await next.acquire()
    assert.ok(await next.verifyOwnership(), '人工移除锁残件后凭据死残件自愈并取得写主')
    await next.release()
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('并发取得时凭据死残件由独占接管锁内的删除自愈,不移动任何文件', async () => {
  const home = await makeLeaseHome()
  const leasePath = leasePathOf(home)
  const lockPath = lockPathOf(home)
  const contenders = Array.from({ length: 6 }, () => new OperationWriterLease(home))
  // 陈旧凭据:持有进程已退出,取得方在独占锁内直接删除后重建。
  await writeFile(leasePath, JSON.stringify({ pid: EXITED_PID }), 'utf8')
  const renames: string[] = []
  const unlinks: UnlinkObservation[] = []
  const realUnlink = patchable.unlink
  patchable.unlink = async (path: Parameters<typeof unlink>[0]) => {
    if (path === leasePath) {
      const lockText = await readFile(lockPath, 'utf8').catch(() => undefined)
      unlinks.push({ path, lockPresent: lockText !== undefined, lockPid: lockText === undefined ? undefined : heldPidOf(lockText) })
    }
    return realUnlink(path)
  }
  const realRenameSync = patchableSync.renameSync
  patchableSync.renameSync = (from, to) => {
    renames.push(`${from} -> ${to}`)
    return realRenameSync(from, to)
  }
  try {
    syncBuiltinESMExports()
    const outcomes = await Promise.all(contenders.map(contender => outcomeOf(contender)))
    assert.deepEqual(renames, [], `凭据自愈不得移动文件(移走会在凭据路径上留下空缺窗口),实际: ${renames.join(', ')}`)
    assert.ok(unlinks.length >= 1, '死残件删除未被拦截:探针未触发,自愈未覆盖')
    for (const observation of unlinks) {
      assert.ok(observation.lockPresent, '死残件删除必须在独占接管锁内进行')
      assert.equal(observation.lockPid, process.pid, '死残件删除时接管锁必须由本进程持有')
    }
    assert.ok(outcomes.filter(holds => holds).length <= 1, `并发取得后至多一个写主,实际 ${outcomes.filter(holds => holds).length}`)
    const ownerIndex = outcomes.findIndex(holds => holds)
    const owner = ownerIndex >= 0 ? contenders[ownerIndex] : undefined
    if (owner !== undefined) assert.ok(await owner.verifyOwnership(), '持有者在竞争收敛后仍核实持有凭据')
  } finally {
    patchableSync.renameSync = realRenameSync
    patchable.unlink = realUnlink
    syncBuiltinESMExports()
    await Promise.allSettled(contenders.map(contender => contender.release()))
    await rm(home, { recursive: true, force: true })
  }
})

test('接管锁被存活实例占用时取得保守拒绝且不创建凭据', async () => {
  const home = await makeLeaseHome()
  // 锁文件被一个存活实例持有:其临界区正在进行取得、自愈或发布,写主归属未知。
  await writeFile(lockPathOf(home), JSON.stringify({ pid: process.pid }), 'utf8')
  const lease = new OperationWriterLease(home)
  try {
    await assert.rejects(() => lease.acquire(), /writer lease/)
    assert.equal(existsSync(leasePathOf(home)), false, '凭据未被创建:锁占用期间保守停写')
    assert.equal(existsSync(lockPathOf(home)), true, '存活持有者的锁保持原样,不得被移走')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('24 个实例竞争取得时至多一个成为写主且持有者不失权', async () => {
  const home = await makeLeaseHome()
  const contenders = Array.from({ length: 24 }, () => new OperationWriterLease(home))
  try {
    const outcomes = await Promise.all(contenders.map(contender => outcomeOf(contender)))
    const held = outcomes.filter(holds => holds)
    assert.equal(held.length, 1, `竞争后应恰有一个写主,实际 ${held.length}`)
    const ownerIndex = outcomes.findIndex(holds => holds)
    const owner = ownerIndex >= 0 ? contenders[ownerIndex] : undefined
    assert.ok(owner !== undefined)
    assert.ok(await owner.verifyOwnership(), '持有者在全部竞争失败后仍核实持有凭据')
    // 释放后同目录可再次取得,竞争不残留阻断。
    await owner.release()
    const next = new OperationWriterLease(home)
    await next.acquire()
    await next.release()
  } finally {
    await Promise.allSettled(contenders.map(contender => contender.release()))
    await rm(home, { recursive: true, force: true })
  }
})

test('无效 PID 的凭据与接管锁一律不采信,保守拒绝', async () => {
  const home = await makeLeaseHome()
  const leasePath = leasePathOf(home)
  const lease = new OperationWriterLease(home)
  try {
    for (const pid of [0, -1, 1.5]) {
      await writeFile(leasePath, JSON.stringify({ pid }), 'utf8')
      await assert.rejects(() => lease.acquire(), /writer lease/, `无效 pid=${pid} 的凭据不得被自愈删除`)
      assert.equal(existsSync(leasePath), true, `无效 pid=${pid} 的凭据未被移走`)
      await rm(leasePath, { force: true })
    }
    await writeFile(leasePath, 'not-json', 'utf8')
    await assert.rejects(() => lease.acquire(), /writer lease/)
    await rm(leasePath, { force: true })
    // 接管锁同样不采信无效 PID:锁残件存在即停写。
    await writeFile(lockPathOf(home), JSON.stringify({ pid: 0 }), 'utf8')
    await assert.rejects(() => lease.acquire(), /writer lease/)
    assert.equal(existsSync(leasePath), false, '锁占用期间凭据未被创建')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('凭据发布失败移除残留空凭据,后续实例仍可取得', async () => {
  const home = await makeLeaseHome()
  const leasePath = leasePathOf(home)
  const lease = new OperationWriterLease(home)
  let sabotaged = false
  const realOpen = patchable.open
  patchable.open = async (path, flags, mode) => {
    const handle = await realOpen(path, flags, mode)
    if (sabotaged || path !== leasePath || flags !== 'wx') return handle
    // 只破坏这一次凭据句柄的 pid 发布:同一句柄的核对与关闭仍走真实实现。
    sabotaged = true
    return redirectHandle(handle, property => {
      if (property === 'writeFile') {
        return async () => {
          throw new Error('simulated publish failure')
        }
      }
      return undefined
    })
  }
  try {
    syncBuiltinESMExports()
    await assert.rejects(() => lease.acquire(), /simulated publish failure/, '发布失败应原样暴露')
    assert.equal(existsSync(leasePath), false, '空凭据已随发布失败移除,不留永久阻断')
    const next = new OperationWriterLease(home)
    await next.acquire()
    assert.ok(await next.verifyOwnership(), '后续实例不被空凭据阻断')
    await next.release()
  } finally {
    patchable.open = realOpen
    syncBuiltinESMExports()
    await rm(home, { recursive: true, force: true })
  }
})

test('释放与并发取得交错时发布仍完成且目录可再次取得', async () => {
  const home = await makeLeaseHome()
  const leasePath = leasePathOf(home)
  const primary = new OperationWriterLease(home)
  const extra = new OperationWriterLease(home)
  const last = new OperationWriterLease(home)
  await primary.acquire()
  let entered = false
  let releaseSettled: Promise<boolean> | undefined
  // 复现发布争用:并发取得者首次创建凭据时,让持有者的释放先跑:释放撞上
  // 接管锁被占用,不得丢下持有句柄与活 PID 凭据残件阻断后续取得。
  const realOpen = patchable.open
  patchable.open = async (path, flags, mode) => {
    if (!entered && path === leasePath && flags === 'wx') {
      entered = true
      releaseSettled = primary.release().then(() => true, () => false)
      await new Promise(resolve => setImmediate(resolve))
    }
    return realOpen(path, flags, mode)
  }
  try {
    syncBuiltinESMExports()
    const first = await outcomeOf(extra)
    const releaseOK = await (releaseSettled ?? Promise.resolve(false))
    if (first) await extra.release()
    const second = await outcomeOf(last)
    assert.ok(entered, '凭据创建未被拦截:探针未触发,交错未覆盖')
    assert.ok(releaseOK, '释放必须在接管锁被占用的争用下完成发布,不留活凭据残件')
    assert.ok(second, '释放后目录可再次取得,不被活 PID 凭据残件阻断')
  } finally {
    patchable.open = realOpen
    syncBuiltinESMExports()
    await Promise.allSettled([primary.release(), extra.release(), last.release()])
    await rm(home, { recursive: true, force: true })
  }
})

test('凭据被外部移走后释放按已让位收场且目录可再次取得', async () => {
  const home = await makeLeaseHome()
  const leasePath = leasePathOf(home)
  const lease = new OperationWriterLease(home)
  await lease.acquire()
  // 模拟人工干预:凭据被移走,原位空缺,持有者句柄仍开启。
  await rename(leasePath, `${leasePath}.external`)
  try {
    assert.equal(await lease.verifyOwnership(), false, '凭据被移走后持有者失权')
    await lease.release()
    assert.equal(await lease.verifyOwnership(), false, '释放后不再持有凭据')
    const next = new OperationWriterLease(home)
    await next.acquire()
    assert.ok(await next.verifyOwnership(), '外部移走不阻断后续取得')
    await next.release()
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('凭据删除失败时释放保留句柄与凭据,重试完成发布', async () => {
  const home = await makeLeaseHome()
  const leasePath = leasePathOf(home)
  const lease = new OperationWriterLease(home)
  const realOpen = patchable.open
  const realUnlink = patchable.unlink
  let closes = 0
  patchable.open = async (path, flags, mode) => {
    const handle = await realOpen(path, flags, mode)
    if (path !== leasePath || flags !== 'wx') return handle
    return redirectHandle(handle, property => {
      if (property === 'close') {
        return async () => {
          closes += 1
          return handle.close()
        }
      }
      return undefined
    })
  }
  patchable.unlink = async (path: Parameters<typeof unlink>[0]) => {
    if (path === leasePath) throw new Error('simulated unlink failure')
    return realUnlink(path)
  }
  try {
    syncBuiltinESMExports()
    await lease.acquire()
    await assert.rejects(() => lease.release(), /simulated unlink failure/, '删除失败应原样暴露')
    assert.equal(closes, 0, '删除失败时句柄与凭据一起保留,不留句柄已关而凭据滞留原位的残局')
    assert.equal(existsSync(leasePath), true, '删除失败时凭据保留原样,不删新持有者的文件')
    // 解除破坏后重试释放:发布完成且凭据移除,不再永久阻断。
    patchable.unlink = realUnlink
    syncBuiltinESMExports()
    await lease.release()
    assert.equal(existsSync(leasePath), false, '重试释放完成发布')
    assert.equal(await lease.verifyOwnership(), false, '释放后不再持有凭据')
  } finally {
    patchable.open = realOpen
    patchable.unlink = realUnlink
    syncBuiltinESMExports()
    await rm(home, { recursive: true, force: true })
  }
})

test('凭据身份无法核实时释放不得当作已让位:报错且凭据保留,恢复后重试完成发布', async () => {
  const home = await makeLeaseHome()
  const leasePath = leasePathOf(home)
  const lease = new OperationWriterLease(home)
  const next = new OperationWriterLease(home)
  const realStat = patchable.stat
  patchable.stat = statFaultOf(leasePath, realStat, 'synthetic read unavailable')
  try {
    syncBuiltinESMExports()
    await lease.acquire()
    // 凭据仍在原位只是身份读不到:与「路径已消失」不同,不得按已让位收场成功。
    await assert.rejects(() => lease.release(), /synthetic read unavailable/, '无法核实凭据身份必须报错')
    assert.equal(existsSync(leasePath), true, '凭据保留原位:能保留句柄重试的不得误删')
    // 解除破坏后重试释放:发布完成,目录可再次取得。
    patchable.stat = realStat
    syncBuiltinESMExports()
    await lease.release()
    assert.equal(existsSync(leasePath), false, '重试释放完成发布')
    await next.acquire()
    assert.ok(await next.verifyOwnership(), '重试发布后目录可再次取得')
    await next.release()
  } finally {
    patchable.stat = realStat
    syncBuiltinESMExports()
    await Promise.allSettled([lease.release(), next.release()])
    await rm(home, { recursive: true, force: true })
  }
})

test('接管锁身份无法核实时放锁错误可见:锁残件待人工确认,下一取得被拒', async () => {
  const home = await makeLeaseHome()
  const leasePath = leasePathOf(home)
  const lockPath = lockPathOf(home)
  const lease = new OperationWriterLease(home)
  const next = new OperationWriterLease(home)
  const realStat = patchable.stat
  try {
    syncBuiltinESMExports()
    await lease.acquire()
    // 故障只在释放阶段挂载:取得时的放锁路径不在此场景内。
    patchable.stat = statFaultOf(lockPath, realStat, 'synthetic lock read unavailable')
    syncBuiltinESMExports()
    // 凭据在锁内核对删除后,放锁无法核实锁文件身份:错误原样暴露,锁残件滞留。
    await assert.rejects(() => lease.release(), /synthetic lock read unavailable/, '无法核实锁身份必须报错')
    assert.equal(existsSync(lockPath), true, '锁残件保留原位待人工确认,不自动接管')
    assert.equal(existsSync(leasePath), false, '凭据已随锁内发布移除,不留活凭据残局')
    // 重试释放幂等收场:发布已完成,句柄已随发布关闭,残件仍须人工确认后移除。
    await lease.release()
    assert.equal(existsSync(lockPath), true, '重试不移除锁残件:一律不自动接管')
    // 人工移除锁残件后:目录可再次取得。
    patchable.stat = realStat
    syncBuiltinESMExports()
    await rm(lockPath, { force: true })
    await next.acquire()
    assert.ok(await next.verifyOwnership(), '人工移除锁残件后目录可再次取得')
    await next.release()
  } finally {
    patchable.stat = realStat
    syncBuiltinESMExports()
    await Promise.allSettled([lease.release(), next.release()])
    await rm(home, { recursive: true, force: true })
  }
})
