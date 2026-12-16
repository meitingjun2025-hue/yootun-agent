/**
 * 跨进程单写者锁测试（node --test）：同进程互斥、释放与幂等、存活持有者与
 * 损坏锁文件一律 `CREATIVE_STORE_BUSY`（不证明单写不接管、不按时间删锁）、
 * PID 复用的可验证死亡接管（/proc starttime，退化平台按存活保守拒绝）、
 * 畸形锁载荷拒绝接管、接管竞态的确定性双进程回归（子进程编排钩子把接管
 * 者暂停在「判定死锁之后、认领之前」，并发接管换锁后恢复方必须归还活锁并
 * BUSY）、并发接管恰一成功、悬挂认领物的复位与清理（占名者自己的悬挂副本
 * 复位即重新持有绝不让位；处理上限之外的他人活锁仍被让位复位）、认领式
 * 释放边界（SIGKILL 死接管 + 有界清理，活者临时文件绝不删除）。
 * 运行：`node --test tests/writer-lock.test.ts`。
 */
import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { once } from 'node:events'
import { test } from 'node:test'
import { CreativeStoreError } from '../src/host/errors.ts'
import { acquireWriterLock, currentPidStart, hasProcPidStart } from '../src/host/writer-lock.ts'

/** 子进程辅助脚本路径（同目录）。 */
const CHILD_SCRIPT = fileURLToPath(new URL('./writer-lock-child.ts', import.meta.url))
/** /proc 平台判定：starttime 精确验证与退化 kill(pid,0) 的分支共用。 */
const HAS_PROC = hasProcPidStart()
/** 测试构造历史锁载荷的固定时间戳（仅诊断字段，不参与持有判定）。 */
const STALE_ACQUIRED_AT = '2026-12-16T08:00:00.000Z'

/** 建立一次性锁目录；测试结束由返回的 dispose 清理（只清自建的临时根）。 */
async function makeLockDir(): Promise<{ dir: string; lockPath: string; dispose(): Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), 'creative-wlock-'))
  return { dir, lockPath: join(dir, 'writer.lock'), dispose: () => rm(dir, { recursive: true, force: true }) }
}

/** 断言得到 BUSY 错误并返回错误对象供进一步核对。 */
async function assertBusy(acquire: () => Promise<unknown>): Promise<CreativeStoreError> {
  try {
    await acquire()
  } catch (error: unknown) {
    assert.ok(error instanceof CreativeStoreError, `expected CreativeStoreError, got ${String(error)}`)
    assert.equal(error.code, 'CREATIVE_STORE_BUSY')
    return error
  }
  throw new Error('expected acquireWriterLock to report CREATIVE_STORE_BUSY')
}

/** 断言失败路径的子进程兜底收尾：已退出的跳过，未退出的等 stdin 关闭自然退出。 */
async function disposeSession(session: ChildSession): Promise<void> {
  if (session.child.exitCode !== null || session.child.signalCode !== null) return
  await session.release()
}

/** spawn 一个立即退出并被 reap 的进程，返回其 pid 作为可验证死亡的持有者。 */
async function spawnDoomedPid(): Promise<number> {
  const doomed = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' })
  await once(doomed, 'exit')
  if (doomed.pid === undefined) throw new Error('doomed child has no pid')
  return doomed.pid
}

/** 预置一份持有者为已死亡进程的锁文件（合法数字段 pidStart，starttime 不匹配）。 */
async function writeStaleLock(lockPath: string, pid: number): Promise<void> {
  const stale = { version: 1, pid, pidStart: '999999999', acquiredAt: STALE_ACQUIRED_AT }
  await writeFile(lockPath, `${JSON.stringify(stale)}\n`, { mode: 0o600 })
}

/** 预置一份持有者为本进程（活）的锁文件。 */
async function writeLiveSelfLock(lockPath: string): Promise<string> {
  const live = { version: 1, pid: process.pid, pidStart: currentPidStart(), acquiredAt: STALE_ACQUIRED_AT }
  const raw = `${JSON.stringify(live)}\n`
  await writeFile(lockPath, raw, { mode: 0o600 })
  return raw
}

interface ChildSession {
  readonly child: ChildProcess
  /** 等待 stdout 出现以任一前缀开头的行，返回该行。 */
  waitForLine(prefixes: readonly string[], timeoutMs?: number): Promise<string>
  /** 向子进程 stdin 写入一行信号（barrier 放行）。 */
  signal(line: string): void
  /** 关闭 stdin 让子进程释放退出（kill 模式外的收尾）。 */
  release(): Promise<void>
}

/** 启动子进程辅助脚本并接好按行收集的 stdout（stderr 缓存进超时诊断）。 */
function spawnChild(lockPath: string, mode: 'clean' | 'kill' | 'hold-stdin' | 'barrier' | 'claimed-barrier', holdMs = 0): ChildSession {
  const args = [CHILD_SCRIPT, lockPath, mode]
  if (mode === 'clean' || mode === 'kill') args.push(String(holdMs))
  const child = spawn(process.execPath, args, { stdio: ['pipe', 'pipe', 'pipe'] })
  let stderr = ''
  child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8') })
  const lines: string[] = []
  let buffered = ''
  child.stdout.on('data', (chunk: Buffer) => {
    buffered += chunk.toString('utf8')
    for (;;) {
      const newline = buffered.indexOf('\n')
      if (newline < 0) break
      lines.push(buffered.slice(0, newline))
      buffered = buffered.slice(newline + 1)
    }
  })
  return {
    child,
    waitForLine: (prefixes: readonly string[], timeoutMs = 10_000) =>
      new Promise<string>((resolve, reject) => {
        const found = () => lines.find((line) => prefixes.some((prefix) => line.startsWith(prefix)))
        const existing = found()
        if (existing !== undefined) {
          resolve(existing)
          return
        }
        const timer = setTimeout(() => {
          reject(new Error(`child did not print ${JSON.stringify(prefixes)} within ${timeoutMs}ms; lines=${JSON.stringify(lines)} stderr=${stderr}`))
        }, timeoutMs)
        child.stdout.on('data', () => {
          const hit = found()
          if (hit !== undefined) {
            clearTimeout(timer)
            resolve(hit)
          }
        })
      }),
    signal: (line: string) => {
      if (child.stdin === null) throw new Error('child stdin is not a pipe')
      child.stdin.write(`${line}\n`)
    },
    release: () =>
      new Promise<void>((resolve, reject) => {
        child.stdin.end()
        const timer = setTimeout(() => {
          child.kill('SIGKILL')
          reject(new Error('child did not exit within 10s after stdin close'))
        }, 10_000)
        child.on('exit', () => {
          clearTimeout(timer)
          resolve()
        })
        child.on('error', (error: Error) => {
          clearTimeout(timer)
          reject(error)
        })
      }),
  }
}

/** 子进程持有锁；`locked` 是 LOCKED 屏障行，`exited` 是进程退出（已 reap，kill(pid,0) 立即可判死）。 */
function startHolder(lockPath: string, exitMode: 'clean' | 'kill', holdMs: number): { locked: Promise<void>; exited: Promise<void> } {
  const session = spawnChild(lockPath, exitMode, holdMs)
  const locked = session.waitForLine(['LOCKED']).then(() => {})
  const exited = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      session.child.kill('SIGKILL')
      reject(new Error('holder child did not exit within 10s'))
    }, 10_000)
    session.child.on('exit', () => { clearTimeout(timer); resolve() })
    session.child.on('error', (error: Error) => { clearTimeout(timer); reject(error) })
  })
  return { locked, exited }
}

test('同进程互斥：第二把获取 BUSY，锁文件保留且含持有者信息', async () => {
  const { lockPath, dispose } = await makeLockDir()
  try {
    const lock = await acquireWriterLock(lockPath)
    const busy = await assertBusy(() => acquireWriterLock(lockPath))
    assert.ok(busy.message.length > 0, 'busy rejection should carry a diagnostic message')
    const raw = await readFile(lockPath, 'utf8')
    assert.ok(raw.includes(String(process.pid)), 'lock file should record the holder pid')
    await lock.release()
  } finally {
    await dispose()
  }
})

test('释放后再获取成功；释放幂等；释放后锁文件消失', async () => {
  const { lockPath, dispose } = await makeLockDir()
  try {
    const first = await acquireWriterLock(lockPath)
    await first.release()
    await first.release()
    assert.equal(existsSync(lockPath), false, 'release should remove the lock file')
    const second = await acquireWriterLock(lockPath)
    await second.release()
  } finally {
    await dispose()
  }
})

test('存活持有者：本进程真实 pid+starttime 的锁文件 → BUSY 且不被强删', async () => {
  const { lockPath, dispose } = await makeLockDir()
  try {
    const pidStart = currentPidStart()
    const holder = { version: 1, pid: process.pid, pidStart, acquiredAt: STALE_ACQUIRED_AT }
    await writeFile(lockPath, `${JSON.stringify(holder)}\n`, { mode: 0o600 })
    await assertBusy(() => acquireWriterLock(lockPath))
    const raw = await readFile(lockPath, 'utf8')
    assert.ok(raw.includes(String(process.pid)), 'a live holder must keep its lock file intact')
  } finally {
    await dispose()
  }
})

test('PID 复用：pid 存活但 starttime 不匹配 → 可验证死亡接管（非 /proc 平台保守 BUSY）', async () => {
  if (!HAS_PROC) {
    const { lockPath, dispose } = await makeLockDir()
    try {
      // 合法数字段 pidStart：退化平台无法验证复用，走 kill(pid,0) 判活后保守拒绝。
      const stale = { version: 1, pid: process.pid, pidStart: '424242', acquiredAt: STALE_ACQUIRED_AT }
      await writeFile(lockPath, `${JSON.stringify(stale)}\n`, { mode: 0o600 })
      await assertBusy(() => acquireWriterLock(lockPath))
    } finally {
      await dispose()
    }
    return
  }
  const { lockPath, dispose } = await makeLockDir()
  try {
    await writeStaleLock(lockPath, await spawnDoomedPid())
    const lock = await acquireWriterLock(lockPath)
    const raw = await readFile(lockPath, 'utf8')
    assert.ok(raw.includes(String(process.pid)), 'takeover should rewrite the lock with the new holder')
    await lock.release()
  } finally {
    await dispose()
  }
})

test('损坏锁文件（空文件与坏 JSON）：BUSY 且原样保留', async () => {
  const { lockPath, dispose } = await makeLockDir()
  try {
    await writeFile(lockPath, '', { mode: 0o600 })
    await assertBusy(() => acquireWriterLock(lockPath))
    assert.equal(await readFile(lockPath, 'utf8'), '')
    await writeFile(lockPath, '{not json', { mode: 0o600 })
    await assertBusy(() => acquireWriterLock(lockPath))
    assert.equal(await readFile(lockPath, 'utf8'), '{not json')
  } finally {
    await dispose()
  }
})

test('锁载荷畸形 pidStart：拒绝接管（BUSY）且锁文件原样保留', async () => {
  const { lockPath, dispose } = await makeLockDir()
  try {
    const deadPid = await spawnDoomedPid()
    // 形状非法的 pidStart 会让锁不可判定（即使 pid 确已死亡也不接管）；
    // 对照组合法数字段在「PID 复用」用例中验证可接管。
    for (const pidStart of ['abc', '', '12x', '-5', '1'.repeat(21), 123, true]) {
      const raw = `${JSON.stringify({ version: 1, pid: deadPid, pidStart, acquiredAt: STALE_ACQUIRED_AT })}\n`
      await writeFile(lockPath, raw, { mode: 0o600 })
      await assertBusy(() => acquireWriterLock(lockPath))
      assert.equal(await readFile(lockPath, 'utf8'), raw, 'a rejected payload must be preserved untouched')
    }
  } finally {
    await dispose()
  }
})

test('真实双进程：子进程持锁期间父进程 BUSY；子进程正常释放后父进程取得', async () => {
  const { lockPath, dispose } = await makeLockDir()
  try {
    const holder = startHolder(lockPath, 'clean', 300)
    await holder.locked
    await assertBusy(() => acquireWriterLock(lockPath))
    await holder.exited
    const lock = await acquireWriterLock(lockPath)
    await lock.release()
  } finally {
    await dispose()
  }
})

test('真实双进程：SIGKILL 崩溃后死锁接管成功且重写锁内容', async () => {
  const { lockPath, dispose } = await makeLockDir()
  try {
    const holder = startHolder(lockPath, 'kill', 300)
    await holder.locked
    await assertBusy(() => acquireWriterLock(lockPath))
    // 进程退出且已 reap 后，残留锁经可验证死亡认领接管。
    await holder.exited
    const lock = await acquireWriterLock(lockPath)
    const raw = await readFile(lockPath, 'utf8')
    assert.ok(raw.includes(String(process.pid)), 'takeover should record the new holder pid')
    await lock.release()
  } finally {
    await dispose()
  }
})

test('接管竞态：判定死锁后锁被并发接管换新，恢复方归还活锁并 BUSY，不破坏新锁', async () => {
  const { lockPath, dispose } = await makeLockDir()
  try {
    await writeStaleLock(lockPath, await spawnDoomedPid())
    // 恢复方 P 暂停在「判定死锁之后、认领之前」。
    const p = spawnChild(lockPath, 'barrier')
    const pExit = once(p.child, 'exit')
    await p.waitForLine(['WAITING'])
    // 竞争方 C 无屏障地完成接管并持有。
    const c = spawnChild(lockPath, 'hold-stdin')
    const lockedLine = await c.waitForLine(['LOCKED'])
    const cPid = Number(lockedLine.slice('LOCKED '.length))
    // 放行 P：其认领会挪到 C 的新锁，必须归还活锁并以 BUSY 收场。
    p.signal('GO')
    const [pCode] = await pExit
    const busyLine = p.waitForLine(['BUSY'])
    assert.match(await busyLine, /^BUSY .+$/, 'the suspended claimant must report BUSY after the lock changed hands')
    assert.equal(pCode, 3, 'the suspended claimant must exit with the BUSY code')
    // C 的新锁原样保留（P 未破坏它）。
    const raw = await readFile(lockPath, 'utf8')
    assert.ok(raw.includes(String(cPid)), 'the concurrent holder lock must stay intact')
    // C 仍有效持有：第三方获取 BUSY；C 释放后可重新获取。
    await assertBusy(() => acquireWriterLock(lockPath))
    await c.release()
    const lock = await acquireWriterLock(lockPath)
    await lock.release()
  } finally {
    await dispose()
  }
})

test('双进程并发接管同一死锁：恰好一个持有，另一个 BUSY', async () => {
  // 多轮重复覆盖认领竞争的不同交错；「恰一成功」是对任意交错的确定性断言。
  for (let round = 0; round < 6; round += 1) {
    const { lockPath, dispose } = await makeLockDir()
    try {
      await writeStaleLock(lockPath, await spawnDoomedPid())
      const a = spawnChild(lockPath, 'hold-stdin')
      const b = spawnChild(lockPath, 'hold-stdin')
      const [lineA, lineB] = await Promise.all([
        a.waitForLine(['LOCKED', 'BUSY']),
        b.waitForLine(['LOCKED', 'BUSY']),
      ])
      const aWon = lineA.startsWith('LOCKED')
      const winnerLine = aWon ? lineA : lineB
      const loserLine = aWon ? lineB : lineA
      assert.ok(
        winnerLine.startsWith('LOCKED') && loserLine.startsWith('BUSY'),
        `exactly one claimant must win; got ${JSON.stringify([lineA, lineB])}`,
      )
      const winner = aWon ? a : b
      const winnerPid = Number(winnerLine.slice('LOCKED '.length))
      const raw = await readFile(lockPath, 'utf8')
      assert.ok(raw.includes(String(winnerPid)), 'the lock file must record the winning holder')
      await winner.release()
      assert.equal(existsSync(lockPath), false, 'the lock file must be gone after the winner releases')
    } finally {
      await dispose()
    }
  }
})

test('占名后自证前自己的锁被并发认领挪走：占名者复位自己的悬挂活锁并确认持有，不出局', async () => {
  const { dir, lockPath, dispose } = await makeLockDir()
  let p: ChildSession | null = null
  try {
    await writeStaleLock(lockPath, await spawnDoomedPid())
    // P 走死锁接管：认领并占名成功后暂停在自证恢复之前。
    const session = spawnChild(lockPath, 'claimed-barrier')
    p = session
    const pExit = once(session.child, 'exit')
    await session.waitForLine(['WAITING'])
    const claimedRaw = await readFile(lockPath, 'utf8')
    assert.ok(claimedRaw.length > 0, 'the claimant must have placed its own lock before suspending')
    // 模拟并发认领者：把占名者的活锁挪到唯一认领悬挂名（lockPath 空缺，
    // 认领在途窗口）。占名者自证将扫到「自己锁的悬挂副本」。
    const suspended = join(dir, '.writer-takeover-suspended-claim.lock')
    await rename(lockPath, suspended)
    session.signal('GO')
    const line = await session.waitForLine(['LOCKED', 'BUSY'])
    assert.ok(
      line.startsWith('LOCKED'),
      `the claimant must restore its own suspended lock and keep holding; got ${JSON.stringify(line)}`,
    )
    assert.equal(await readFile(lockPath, 'utf8'), claimedRaw, 'the restored lock must be byte-identical to the claimant lock')
    assert.equal(existsSync(suspended), false, 'the suspended own copy must be cleaned up after restore')
    await session.release()
    const [pCode] = await pExit
    assert.equal(pCode, 0, 'the claimant must exit cleanly after restoring its own lock')
    assert.equal(existsSync(lockPath), false, 'release must remove the restored lock')
  } finally {
    if (p !== null) await disposeSession(p)
    await dispose()
  }
})

test('残留超过处理上限：他人悬挂活锁仍被让位复位，占名者 BUSY 不形成双持有', async () => {
  const { dir, lockPath, dispose } = await makeLockDir()
  let h: ChildSession | null = null
  let c: ChildSession | null = null
  try {
    h = spawnChild(lockPath, 'hold-stdin')
    await h.waitForLine(['LOCKED'])
    const heldRaw = await readFile(lockPath, 'utf8')
    // 预置 9 个死亡进程 staging 残留 + 1 个悬挂的他人活锁：字典序 staging
    // （数字段）排前、takeover 排后，有界截断（前 8 项）永远扫不到该活锁。
    const deadPid = await spawnDoomedPid()
    const staleRaw = `${JSON.stringify({ version: 1, pid: deadPid, pidStart: '999999999', acquiredAt: STALE_ACQUIRED_AT })}\n`
    for (let i = 0; i < 9; i += 1) {
      await writeFile(join(dir, `.writer-${deadPid}-junk-${i}.lock`), staleRaw, { mode: 0o600 })
    }
    const suspendedLive = join(dir, '.writer-takeover-suspended-live.lock')
    await rename(lockPath, suspendedLive)
    // C 占名成功后的自证必须越过清理上限发现悬挂活锁并让位复位。
    c = spawnChild(lockPath, 'hold-stdin')
    const cLine = await c.waitForLine(['LOCKED', 'BUSY'])
    assert.ok(
      cLine.startsWith('BUSY'),
      `the claimant must yield to a suspended live lock beyond the recovery cap; got ${JSON.stringify(cLine)}`,
    )
    assert.equal(await readFile(lockPath, 'utf8'), heldRaw, 'the suspended live lock must be restored byte-identical')
    assert.equal(existsSync(suspendedLive), false, 'the suspended live lock copy must be cleaned up after restore')
    // H 仍有效持有：第三方 BUSY；H 释放后可重新获取。
    await assertBusy(() => acquireWriterLock(lockPath))
    await h.release()
    const lock = await acquireWriterLock(lockPath)
    await lock.release()
  } finally {
    if (c !== null) await disposeSession(c)
    if (h !== null) await disposeSession(h)
    await dispose()
  }
})

test('悬挂认领物中的活锁：占名者让位复位原持有者，不形成双持有', async () => {
  const { dir, lockPath, dispose } = await makeLockDir()
  try {
    const h = spawnChild(lockPath, 'hold-stdin')
    await h.waitForLine(['LOCKED'])
    const heldRaw = await readFile(lockPath, 'utf8')
    // 模拟认领悬挂：把 H 的锁挪到唯一认领名后「中断」（lockPath 空缺）。
    const suspended = join(dir, '.writer-takeover-suspended-1.lock')
    await rename(lockPath, suspended)
    // C 占名成功后的自证发现悬挂活锁：撤名复位，重新竞争后 BUSY。
    const c = spawnChild(lockPath, 'hold-stdin')
    const busyLine = await c.waitForLine(['BUSY'])
    assert.ok(busyLine.startsWith('BUSY'), 'the claimant must not confirm holding while a live lock is suspended')
    assert.equal(await readFile(lockPath, 'utf8'), heldRaw, 'the suspended live lock must be restored byte-identical')
    assert.equal(existsSync(suspended), false, 'the suspended claim file must be cleaned up after restore')
    assert.ok(!(await readFile(lockPath, 'utf8')).includes(String(process.pid)), 'no other writer may remain on the lock')
    // H 仍有效持有并可正常释放。
    await assertBusy(() => acquireWriterLock(lockPath))
    await h.release()
    assert.equal(existsSync(lockPath), false)
  } finally {
    await dispose()
  }
})

test('残留恢复：悬挂死锁副本与死亡进程 staging 被清理，活者 staging 保留', async () => {
  const { dir, lockPath, dispose } = await makeLockDir()
  try {
    const deadPid = await spawnDoomedPid()
    const staleRaw = `${JSON.stringify({ version: 1, pid: deadPid, pidStart: '999999999', acquiredAt: STALE_ACQUIRED_AT })}\n`
    const deadTakeover = join(dir, '.writer-takeover-dead0-residue.lock')
    const deadStaging = join(dir, `.writer-${deadPid}-deadstaging.lock`)
    await writeFile(deadTakeover, staleRaw, { mode: 0o600 })
    await writeFile(deadStaging, staleRaw, { mode: 0o600 })
    const liveStaging = join(dir, `.writer-${process.pid}-livestaging.lock`)
    await writeFile(liveStaging, `${JSON.stringify({ version: 1, pid: process.pid, pidStart: currentPidStart(), acquiredAt: STALE_ACQUIRED_AT })}\n`, { mode: 0o600 })
    const c = spawnChild(lockPath, 'hold-stdin')
    await c.waitForLine(['LOCKED'])
    assert.equal(existsSync(deadTakeover), false, 'a suspended dead lock copy must be cleaned up')
    assert.equal(existsSync(deadStaging), false, 'a dead process staging file must be cleaned up')
    assert.equal(existsSync(liveStaging), true, 'a live process staging file must never be deleted')
    await c.release()
  } finally {
    await dispose()
  }
})

test('释放边界：锁被外力移除后释放幂等不复活；悬挂物中的自己锁副本被回收', async () => {
  const { dir, lockPath, dispose } = await makeLockDir()
  try {
    // 场景 1：持有期间锁文件被外力移除，释放不复活、不报错。
    const removed = spawnChild(lockPath, 'hold-stdin')
    await removed.waitForLine(['LOCKED'])
    await rm(lockPath)
    await removed.release()
    assert.equal(existsSync(lockPath), false, 'release must not resurrect a removed lock file')

    // 场景 2：自己的锁被挪到悬挂物、lockPath 上是他人活锁——释放归还他人
    // 锁原样保留，并回收自己的悬挂副本。
    const holder = spawnChild(lockPath, 'hold-stdin')
    await holder.waitForLine(['LOCKED'])
    const suspended = join(dir, '.writer-takeover-own-copy.lock')
    await rename(lockPath, suspended)
    const foreignRaw = await writeLiveSelfLock(lockPath)
    await holder.release()
    assert.equal(await readFile(lockPath, 'utf8'), foreignRaw, 'a foreign live lock must be left intact')
    assert.equal(existsSync(suspended), false, 'the holder must reclaim its own suspended copy')
  } finally {
    await dispose()
  }
})
