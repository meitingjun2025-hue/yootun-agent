/**
 * 小红书 dispose 统一收口：后台任务登记表与卸载预算在
 * [kit](../../../packages/dsh-workbench-host-kit/src/task-registry.ts)，本模块
 * 只保留小红书的信号表形状（login/probe/collect 三表）的收口顺序。dispose 按
 * 「拒绝新请求 → abort 全部信号 → awaitSettled(预算) → running 记录标
 * interrupted 落盘 → 清理 controllers」收口。等待与计时器赛跑：任务正常收敛时
 * 计时器被清除；永不 settle 的任务（Chrome close 挂起等）被预算兜住，超时后
 * dispose 照常完成，被 abort 的任务随后 settle 时其 finally（锁释放、临时
 * profile 清理）照常执行。
 * @module
 */
import { DEFAULT_DISPOSE_BUDGET_MS, type TaskRegistry } from '@yootun/dsh-workbench-host-kit'
import { markRunInterruptedIfRunning } from './runs.ts'
import { safeCode } from './errors.ts'

export { createTaskRegistry, DEFAULT_DISPOSE_BUDGET_MS, type TaskRegistry, type AwaitSettledOutcome } from '@yootun/dsh-workbench-host-kit'

/**
 * dispose 统一收口：①deps.disposing 置位（route handler 稳定拒绝新 action，
 * 稳定码 plugin_disposing）②abort 全部登录/探测/采集信号（登录 10 分钟等待与
 * 采集翻页在 await 点检查 abort 提前退出）③等所有登记任务 settle 至多
 * `disposeBudgetMs`（含晚 factory 清理与发布打开；耗尽时告警并继续——挂起任务
 * 的 finally 随其 settle 照常执行）④把仍 running 的采集 run 在 runs.json 里标
 * interrupted（进程可能不重启：与启动恢复语义一致，清空 collectRuns 前落盘）
 * ⑤清空 controllers。
 * @param options.deps - Host deps（含 signals/registry/disposing 标志与 root）。
 * @param budget.disposeBudgetMs - 卸载预算毫秒（Config.disposeBudgetMs 透传；
 *   缺省 {@linkcode DEFAULT_DISPOSE_BUDGET_MS}）。
 * @param budget.warn - 预算耗尽告警（插件 logger；缺省不记录）。
 */
export async function disposeHostTasks(options: {
  deps: {
    root: string
    disposing: boolean
    loginSignals: Map<string, AbortController>
    probeSignals: Map<string, AbortController>
    collectSignals: Map<string, AbortController>
    loginRuns: Map<string, unknown>
    collectRuns: Map<string, { accountId: string; status: string }>
    collectIdempotency: Map<string, unknown>
    collectLatestByAccount: Map<string, unknown>
    taskRegistry: TaskRegistry
  }
}, budget: {
  disposeBudgetMs?: number | undefined
  warn?: ((message: string) => void) | undefined
} = {}): Promise<void> {
  const { deps } = options
  deps.disposing = true
  for (const controller of deps.loginSignals.values()) controller.abort()
  for (const controller of deps.probeSignals.values()) controller.abort()
  for (const controller of deps.collectSignals.values()) controller.abort()
  const outcome = await deps.taskRegistry.awaitSettled(budget.disposeBudgetMs ?? DEFAULT_DISPOSE_BUDGET_MS)
  if (outcome.exhausted) budget.warn?.(`lifecycle: dispose budget exhausted, ${outcome.pending} tasks pending`)
  // 仍 running 的采集 run：编排未 settle（预算耗尽）或已被 abort 但尚未写终态
  // ——在清空进程内表之前把 runs.json 的 running 记录标 interrupted（重启恢复
  // 语义一致；单账号单飞，同账号至多一条 running 记录）。写失败只告警：记录
  // 保持原状，collect.status 的恢复投影仍能对账。
  const interruptedAccounts = new Set<string>()
  for (const run of deps.collectRuns.values()) {
    if (run.status === 'running') interruptedAccounts.add(run.accountId)
  }
  for (const accountId of interruptedAccounts) {
    try {
      // 队列内原子判定：仅当记录仍 running 才标 interrupted（迟到 settle 的
      // 真实终态不覆盖）。
      await markRunInterruptedIfRunning(deps.root, accountId)
    } catch (error) {
      budget.warn?.(`lifecycle: interrupted-run persist failed (${accountId}): ${safeCode(error)}`)
    }
  }
  deps.loginSignals.clear()
  deps.probeSignals.clear()
  deps.collectSignals.clear()
  // 登录与采集记录随卸载清空（2.2 / 2.3 卸载行）。
  deps.loginRuns.clear()
  deps.collectRuns.clear()
  deps.collectIdempotency.clear()
  deps.collectLatestByAccount.clear()
}
