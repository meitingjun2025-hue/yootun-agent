/**
 * 长轮询客户端（设计规格 5.4 的工单 M0 最小形态）：`start()` 完成 `notifystart`
 * 握手与首次同步后把 bot 置 ONLINE，进入后台循环；`stop()` 中止在途请求、等
 * 待在途批处理、发出 `notifystop`。整批 intake 成功才推进游标（未完成不推进，
 * 下轮以旧游标重拉，服务端重放由宿主幂等吸收）。握手重试、`-14` → fatal 的
 * `PlatformError` 包装、失败退避、毒消息与 epoch 全量防竞态随工单 M1 落地。
 * @module @yootun/cordis-plugin-im-adapter-weixin/poll
 */
import type { Context } from '@deepseek-ai/cordis'
import { Status } from '@deepseek-ai/cordis-plugin-im-core'
import type { WeixinBot } from './bot.ts'
import { WeixinApiError } from './errors.ts'

/** Delay between loop rounds after a failure; the exponential backoff of 5.4 lands with工单 M1. */
const RETRY_DELAY_MS = 250

/** Delay a promise by `ms`, rejecting with the abort reason once the signal fires. */
function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      reject(signal.reason)
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    if (signal.aborted) return onAbort()
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * The long-poll loop of one weixin bot. A single instance lives as long as the
 * bot (`bot.pollClient`); `start()` / `stop()` are idempotent.
 */
export class WeixinPollClient {
  private epoch = 0
  private controller: AbortController | undefined = undefined
  private active = false
  private loop: Promise<void> | undefined = undefined
  private failures = 0
  /** The `get_updates_buf` cursor this client holds; empty before the first sync. */
  private cursor = ''

  private readonly bot: WeixinBot

  constructor(ctx: Context, bot: WeixinBot) {
    // Cordis 的插件类构造按 (ctx, …rest) 传入；`ctx.plugin(WeixinPollClient, bot)` 的第二参即 bot。
    void ctx
    this.bot = bot
    bot.pollClient = this
  }

  /** Whether the loop is running (between a `start()` that passed the handshake and the matching `stop()`). */
  get running(): boolean {
    return this.active
  }

  /** Consecutive failed syncs of the loop (test observability). */
  get consecutiveFailures(): number {
    return this.failures
  }

  /**
   * Handshake, first sync, then run the loop in the background. Already
   * running answers immediately; a failed handshake or first sync puts the
   * client back to stopped and rethrows (M0 rethrows the transport error as
   * is — the `PlatformError` fatal / retryable wrapping lands with工单 M1).
   * @throws whatever the handshake or first sync raised.
   */
  async start(): Promise<void> {
    if (this.active) return
    const epoch = ++this.epoch
    const controller = new AbortController()
    this.controller = controller
    this.active = true
    try {
      await this.bot.api.notifyStart(controller.signal)
      const first = await this.bot.api.getUpdates('', controller.signal)
      if (epoch !== this.epoch) return
      this.bot.selfId = this.bot.config.botId
      this.bot.online()
      const complete = await this.intake(first, controller.signal)
      if (epoch !== this.epoch) return
      if (complete && first.cursor !== '') this.cursor = first.cursor
      this.failures = 0
    } catch (error: unknown) {
      this.active = false
      this.controller = undefined
      throw error
    }
    // 循环的拒绝兜底（设计规格 5.4）：status setter 同步派发 login-* 事件，任一
    // 监听器抛错都会让 run() 从状态变更语句拒绝；这里收容并记 error，绝不让未
    // 处理拒绝逃到事件循环（重连由宿主重新挂载，core 的 start 只调用一次 connect）。
    this.loop = this.run(epoch, controller).catch((error: unknown) => {
      this.bot.ctx.logger.error('weixin: the long-poll loop ended on an error: %s',
        error instanceof Error ? error.message : String(error))
    })
  }

  /**
   * Abort the in-flight request, wait for the in-flight intake, and send the
   * stop notice (a refused notice is a warning — the platform resumes
   * delivering without it). Idempotent; a client that never started is a no-op.
   */
  async stop(): Promise<void> {
    if (!this.active) return
    this.epoch += 1
    this.controller?.abort()
    const loop = this.loop
    this.loop = undefined
    if (loop !== undefined) {
      try {
        await loop
      } catch (error: unknown) {
        // loop 在 start() 处已被收容，此分支不应到达；防御未来的改动让循环拒绝外泄。
        this.bot.ctx.logger.warn('weixin: the stopped long-poll loop rejected: %s',
          error instanceof Error ? error.message : String(error))
      }
    }
    try {
      await this.bot.api.notifyStop()
    } catch (error: unknown) {
      this.bot.ctx.logger.warn('weixin: the stop notice was not confirmed: %s', error instanceof Error ? error.message : String(error))
    }
    this.active = false
    this.controller = undefined
    this.failures = 0
  }

  /**
   * The background loop: sync, intake, advance the cursor on a complete batch,
   * and back off after a failure. Never lets a rejection escape to the event
   * loop; exits on abort or a newer generation.
   * @param epoch - the generation this loop was started under.
   * @param controller - the abort controller of this generation.
   */
  private async run(epoch: number, controller: AbortController): Promise<void> {
    const signal = controller.signal
    while (!signal.aborted && epoch === this.epoch) {
      let cursor = this.cursor
      let updates
      try {
        updates = await this.bot.api.getUpdates(cursor, signal)
      } catch (error: unknown) {
        if (signal.aborted || epoch !== this.epoch) return
        this.failures += 1
        this.bot.status = Status.RECONNECT
        this.bot.ctx.logger.warn('weixin: the message sync failed (%s); retrying in %d ms',
          error instanceof Error ? error.message : String(error), RETRY_DELAY_MS)
        try {
          await delay(RETRY_DELAY_MS, signal)
        } catch {
          return
        }
        continue
      }
      const complete = await this.intake(updates, signal)
      if (signal.aborted || epoch !== this.epoch) return
      if (!complete) {
        // 未完成的批次不推进游标，下轮以旧游标重拉；重拉前退避（可被中止打断），
        // 避免对同一批持续性失败热循环（设计规格 5.4 的指数退避随工单 M1 落地）。
        try {
          await delay(RETRY_DELAY_MS, signal)
        } catch {
          return
        }
        continue
      }
      if (updates.cursor !== '') this.cursor = updates.cursor
      this.failures = 0
      if (this.bot.status !== Status.ONLINE) this.bot.online()
    }
  }

  /**
   * Intake one batch in server order. Each message is decoded and received
   * before the loop advances the cursor, so a failure leaves the batch
   * unacknowledged: the next round re-pulls it and the host deduplicates the
   * already-received sessions. `message_type === 2` frames are the bot's own
   * messages and skipped to avoid a self-loop.
   * @param updates - the sync answer.
   * @param signal - the abort signal of the current generation.
   * @returns whether the batch completed (the cursor may advance).
   */
  private async intake(updates: { msgs: Record<string, unknown>[] }, signal: AbortSignal): Promise<boolean> {
    for (const message of updates.msgs) {
      if (signal.aborted) return false
      if (message.message_type === 2) continue
      const id = typeof message.message_id === 'string' && message.message_id !== '' ? message.message_id
        : typeof message.client_id === 'string' && message.client_id !== '' ? message.client_id : undefined
      if (id === undefined) {
        this.bot.ctx.logger.warn('weixin dropped a message without message_id and client_id')
        continue
      }
      const userId = message.from_user_id
      if (typeof userId !== 'string' || userId === '') {
        this.bot.ctx.logger.warn('weixin dropped the message %s without from_user_id', id)
        continue
      }
      try {
        const sessions = await this.bot.decodeEvent(message)
        for (const session of sessions) await this.bot.receive(session)
      } catch (error: unknown) {
        // 工单 M1 增加毒消息计数与丢弃；本阶段该消息留在未推进的游标处重拉重试。
        this.bot.ctx.logger.warn('weixin: the intake of the message %s failed; the batch stays unacknowledged: %s',
          id, error instanceof WeixinApiError || error instanceof Error ? error.message : String(error))
        return false
      }
    }
    return true
  }
}
