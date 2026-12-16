/**
 * 视频任务轮询间隔等待：只提供可取消的纯延时，不承载任何业务状态。
 * @module
 */
import { MediaWorkflowError } from './errors.ts'

/** 等待边界与测试注入。 */
export interface WaitLimits {
  /** 单次等待下限（秒）。 */
  minSeconds: number
  /** 单次等待上限（秒）。 */
  maxSeconds: number
  /** 测试注入时钟；缺省 `Date.now`。 */
  now?: () => number
  /** 测试注入 timer 工厂；缺省使用 `setTimeout` 并调用 `unref()`。 */
  scheduleTimeout?: (callback: () => void, ms: number) => { unref(): void }
  /** 测试注入的句柄清除；缺省使用 `clearTimeout`。已执行句柄的清除必须无副作用。 */
  clearTimeout?: (timer: { unref(): void }) => void
}

/** 成功等待的结果。 */
export interface WaitedResult {
  /** 实际等待毫秒数。 */
  waitedMs: number
}

/**
 * 校验一次轮询等待秒数。
 * @param seconds - 模型提供的秒数。
 * @param limits - 等待边界。
 * @returns nothing。
 * @throws {MediaWorkflowError} 非整数或越界时 `wait_invalid`。
 */
function assertSeconds(seconds: number, limits: WaitLimits): void {
  if (!Number.isInteger(seconds) || seconds < limits.minSeconds || seconds > limits.maxSeconds) {
    throw new MediaWorkflowError('wait_invalid')
  }
}

/**
 * 等待指定的轮询间隔。
 * @param seconds - 一次等待的秒数。
 * @param signal - 当前工具执行取消信号。
 * @param limits - 等待边界与测试注入。
 * @returns 实际等待毫秒数。
 * @throws {MediaWorkflowError} 输入越界 `wait_invalid`；取消 `wait_aborted`。
 */
export async function waitSeconds(seconds: number, signal: AbortSignal | undefined, limits: WaitLimits): Promise<WaitedResult> {
  assertSeconds(seconds, limits)
  const now = limits.now ?? Date.now
  const schedule = limits.scheduleTimeout ?? ((callback: () => void, ms: number) => {
    const timer = setTimeout(callback, ms)
    return timer
  })
  const clear = limits.clearTimeout ?? ((timer: { unref(): void }): void => {
    // 缺省清除只接真实 setTimeout 句柄；注入句柄按 Node 语义清除无副作用。
    clearTimeout(timer as NodeJS.Timeout)
  })
  const startedAt = now()
  return new Promise<WaitedResult>((resolve, reject) => {
    let timer: { unref(): void } | undefined
    let settled = false
    const onAbort = (): void => {
      if (settled) return
      settled = true
      if (timer !== undefined) clear(timer)
      signal?.removeEventListener('abort', onAbort)
      reject(new MediaWorkflowError('wait_aborted'))
    }
    const onTimeout = (): void => {
      if (settled) return
      settled = true
      if (timer !== undefined) clear(timer)
      signal?.removeEventListener('abort', onAbort)
      resolve({ waitedMs: now() - startedAt })
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    if (signal?.aborted === true) {
      signal.removeEventListener('abort', onAbort)
      reject(new MediaWorkflowError('wait_aborted'))
      return
    }
    timer = schedule(onTimeout, seconds * 1000)
    // 无论注入还是真实 timer，都由本函数统一保证等待不占据事件循环句柄。
    timer.unref()
  })
}
