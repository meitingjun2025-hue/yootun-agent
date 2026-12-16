/**
 * 单写者锁双进程测试的子进程辅助（非测试文件，不进 test 接线）：占用指定
 * 锁、按模式报告与收尾。stdout 报告行为 `LOCKED <pid>`（持有成功）或
 * `BUSY <diagnostic>`（获取失败），exit 码 0=持有并正常收尾、3=BUSY、
 * 2=用法错误。模式：
 * - `clean <holdMs>`：LOCKED 后 holdMs 毫秒正常释放退出；
 * - `kill <holdMs>`：LOCKED 后 holdMs 毫秒 SIGKILL 自杀模拟持有者崩溃（锁
 *   文件残留、无释放）；
 * - `hold-stdin`：LOCKED 后等 stdin 关闭再释放退出（父测试用 stdin 控制
 *   持有窗口）；
 * - `barrier`：接管判定死锁后在编排钩子内报 `WAITING` 并等 stdin 收到
 *   `GO` 行才继续，用于把进程确定性暂停在「判定死锁之后、认领之前」，
 *   回归接管竞态。
 * - `claimed-barrier`：死锁认领并占名成功后报 `WAITING` 等 `GO`，把进程
 *   确定性暂停在「占名之后、自证恢复之前」，回归占名自证竞态。
 * 仅用于父进程测试注入，无其他消费方。
 * 运行：`node tests/writer-lock-child.ts <lockPath> <mode> [holdMs]`。
 */
import { acquireWriterLock, type AcquireWriterLockOptions, type WriterLockHandle } from '../src/host/writer-lock.ts'

const [lockPath, mode, holdMsRaw] = process.argv.slice(2)
if (
  lockPath === undefined ||
  (mode !== 'clean' && mode !== 'kill' && mode !== 'hold-stdin' && mode !== 'barrier' && mode !== 'claimed-barrier')
) {
  console.error('usage: writer-lock-child.ts <lockPath> <clean|kill|hold-stdin|barrier|claimed-barrier> [holdMs]')
  process.exit(2)
}
const holdMs = mode === 'clean' || mode === 'kill' ? Number(holdMsRaw) : 0
if (!Number.isFinite(holdMs) || holdMs < 0 || holdMs > 60_000) {
  console.error('holdMs must be a finite number in [0, 60000]')
  process.exit(2)
}

/** 等 stdin 出现含 `needle` 的输入行（barrier 放行信号）。 */
function waitForLine(needle: string): Promise<void> {
  return new Promise((resolve) => {
    let buffered = ''
    const onData = (chunk: Buffer) => {
      buffered += chunk.toString('utf8')
      if (buffered.includes(needle)) {
        process.stdin.off('data', onData)
        resolve()
      }
    }
    process.stdin.on('data', onData)
  })
}

/** 等 stdin 关闭（父测试结束持有窗口）。 */
function waitForStdinClose(): Promise<void> {
  return new Promise((resolve) => {
    process.stdin.resume()
    process.stdin.on('close', resolve)
  })
}

// barrier 与 claimed-barrier 模式经编排钩子把本进程分别暂停在「判定死锁
// 之后、认领之前」与「占名之后、自证恢复之前」。
const barrierHook = async () => {
  process.stdout.write('WAITING\n')
  await waitForLine('GO')
}
const options: AcquireWriterLockOptions = mode === 'barrier'
  ? { onDeadHolderConfirmed: barrierHook }
  : mode === 'claimed-barrier'
    ? { onNameClaimed: barrierHook }
    : {}
let lock: WriterLockHandle
try {
  lock = await acquireWriterLock(lockPath, options)
} catch (error: unknown) {
  const message = error instanceof Error ? error.message : String(error)
  process.stdout.write(`BUSY ${message}\n`)
  process.exit(3)
}
process.stdout.write(`LOCKED ${process.pid}\n`)

if (mode === 'clean') {
  setTimeout(() => {
    void lock.release().then(() => { process.exit(0) })
  }, holdMs)
} else if (mode === 'kill') {
  // 模拟持有者崩溃：锁文件残留、无释放路径。
  setTimeout(() => { process.kill(process.pid, 'SIGKILL') }, holdMs)
} else {
  // hold-stdin 与 barrier：持有窗口由父测试的 stdin 关闭控制。
  await waitForStdinClose()
  await lock.release()
  process.exit(0)
}
