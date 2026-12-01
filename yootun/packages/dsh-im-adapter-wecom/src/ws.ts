/**
 * 企业微信智能机器人长连接（设计规格 5.4）：订阅握手、心跳与 pong 丢失判定、
 * 帧分发（命令回执进 pending 表；回调帧背压入队，全部会话接收成功后才出队，
 * 解码或接收失败保留帧首按 `ws.retryInterval` 重试，连续失败达
 * `ws.maxIntakeRetries` 丢弃并继续处理后续帧）、`disconnected_event` 被踢退避。
 * 退避、状态与释放由 core 的 `WsClientBase` 承担，本类只实现协议。
 * @module @yootun/cordis-plugin-im-adapter-wecom/ws
 */
import { type Context, PlatformError, Status, type WebSocket, WsClientBase } from '@deepseek-ai/cordis-plugin-im-core'
import {} from '@deepseek-ai/cordis-plugin-http'
import { IM_DISPLACED_ERROR_CODE } from '@yootun/dsh-im-kit'
import type { WecomCallbackFrame, WecomReceipt } from './api.ts'
import { parseFrame } from './api.ts'
import type { WecomBot } from './bot.ts'

/** One queued callback frame: the wire size feeds the queue byte bound, the attempts feed the poison-frame budget. */
interface IntakeEntry {
  frame: WecomCallbackFrame
  bytes: number
  /** Consecutive failed decodes or receives of this frame; `ws.maxIntakeRetries` drops it. */
  attempts: number
}

/**
 * The long connection of one wecom bot (`bot.adapter`).
 *
 * A single instance lives as long as the bot; the adapter's frame limits, heartbeat and displaced backoff come from
 * `bot.config.ws` on every connection attempt, so a reloaded configuration applies on the next reconnect.
 */
export class WecomWsClient extends WsClientBase<WecomBot> {
  /**
   * Set when the platform answered the subscription with a non-0 `errcode` (e.g. bad credentials): no reconnect until
   * the bot is remounted. Sticky within this instance on purpose — a refused credential does not heal by retrying; a
   * reload builds a new client with the fresh configuration.
   */
  private fatal = false
  /** Set while the displaced backoff runs; blocks core reconnects until the timer clears it. */
  private displaced = false
  private displacedTimer: ReturnType<typeof setTimeout> | undefined
  /** Callback frames accepted but not yet admitted, with their wire size for the queue byte bound. */
  private readonly queue: IntakeEntry[] = []
  private draining = false
  private warnedBackpressure = false
  /** The intake retry timer; a singleton so a run of failed admissions cannot stack retries. */
  private intakeTimer: ReturnType<typeof setTimeout> | undefined
  /**
   * Monotonic generation of the intake queue. Every {@link stop} bumps it; a drain run captures it at entry and
   * re-checks before every queue mutation and timer arm, so work started before a stop never touches the queue a
   * later connection fills and never re-arms a retry past the stop.
   */
  private epoch = 0

  /** Callback frames accepted but not yet admitted (test observability of the intake backlog). */
  get pendingIntake(): number {
    return this.queue.length
  }

  /** Whether the singleton intake retry timer is armed (test observability of the stop race). */
  get intakeRetryArmed(): boolean {
    return this.intakeTimer !== undefined
  }

  constructor(ctx: Context, bot: WecomBot) {
    super(ctx, bot, bot.config.ws)
    bot.adapter = this
  }

  // -------------------------------------------------------------------------------------------------------------
  // Transport contract of the bot

  async connect(): Promise<void> {
    await this.start()
  }

  async disconnect(): Promise<void> {
    await this.stop()
  }

  override async stop(): Promise<void> {
    // Generation bump first: an in-flight drain run (tracked below, so `super.stop()` awaits it) observes the new
    // epoch, leaves the queue to this reset and arms no retry timer past the stop.
    this.epoch += 1
    clearTimeout(this.displacedTimer)
    this.displacedTimer = undefined
    this.displaced = false
    clearTimeout(this.intakeTimer)
    this.intakeTimer = undefined
    this.queue.length = 0
    this.draining = false
    this.bot.api.detach()
    await super.stop()
  }

  // -------------------------------------------------------------------------------------------------------------
  // `WsClientBase` hooks

  protected override getActive(): boolean {
    return !this.displaced && !this.fatal && this.bot.isActive
  }

  protected override setStatus(status: Status, error?: Error): void {
    this.bot.status = status
    this.bot.error = error
  }

  /**
   * Open the socket through the HTTP plugin, so proxy configuration and the `http/websocket` hook apply. Transport
   * security (`wss://` unless `allowInsecureWs`) is validated once in the `WecomBot` constructor, so a misconfigured
   * URL fails at load instead of per connection attempt (design spec §10).
   * @param signal - cancellation of the whole connection attempt.
   * @returns the socket, before it is open.
   */
  protected async prepare(signal: AbortSignal): Promise<WebSocket> {
    signal.throwIfAborted()
    return this.bot.ctx.http.ws(this.bot.config.wsUrl)
  }

  /**
   * Wire the protocol onto one open socket: subscribe once, start the heartbeat, and hand every frame to
   * {@link receive}. The bot identity is static (`config.botId`), so the subscription receipt is what turns the bot
   * online.
   *
   * @param socket - the open socket.
   * @param signal - aborted when this socket is done; the heartbeat and the listeners die with it.
   */
  protected async accept(socket: WebSocket, signal: AbortSignal): Promise<void> {
    const bot = this.bot
    const config = bot.config
    bot.api.attach(socket)

    let missedPongs = 0
    let heartbeat: ReturnType<typeof setTimeout> | undefined
    const heartbeatOnce = (): void => {
      if (signal.aborted) return
      void bot.api.request('ping', undefined, config.ws.heartbeatMs).then(() => {
        missedPongs = 0
      }, (error: unknown) => {
        if (signal.aborted) return
        missedPongs += 1
        // 连续两个周期未收到 pong 视为连接失效，关闭 socket 让 core 重连（设计 4.1）。
        if (missedPongs >= 2) {
          bot.ctx.logger.error('wecom heartbeat lost %d consecutive pongs; reconnecting: %s', missedPongs, error)
          socket.close(3000, 'heartbeat lost')
          return
        }
        bot.ctx.logger.warn('wecom heartbeat missed a pong (%d of 2): %s', missedPongs, error)
      }).finally(() => {
        if (!signal.aborted) heartbeat = setTimeout(heartbeatOnce, config.ws.heartbeatMs)
      })
    }

    const receive = ({ data }: WebSocket.MessageEvent): void => {
      if (signal.aborted) return
      if (typeof data !== 'string') {
        bot.ctx.logger.warn('wecom dropped a non-text frame (%s)', typeof data)
        return
      }
      const bytes = Buffer.byteLength(data)
      if (bytes > config.ws.maxFrameBytes) {
        bot.ctx.logger.error('wecom dropped a frame beyond maxFrameBytes (%d)', config.ws.maxFrameBytes)
        return
      }
      const frame = parseFrame(data)
      if (frame === undefined) {
        bot.ctx.logger.error('wecom dropped a malformed frame: %s', data.length > 200 ? `${data.slice(0, 200)}…` : data)
        return
      }
      if ('errcode' in frame) {
        // 命令回执：按 req_id 关联进 pending 表；无等待者的回执（迟到/心跳）直接丢弃。
        bot.api.resolve(frame)
        return
      }
      if (isDisplaced(frame)) {
        this.markDisplaced()
        return
      }
      this.enqueue(frame, bytes, socket)
    }

    const cleanup = (): void => {
      clearTimeout(heartbeat)
      socket.removeEventListener('message', receive)
      bot.api.detach()
    }
    signal.addEventListener('abort', cleanup, { once: true })
    // 帧监听先于订阅：回执可能在订阅等待期间到达（平台是异步应答的）。
    socket.addEventListener('message', receive)

    try {
      // 订阅有频率保护：每次连接只订阅一次。平台实际回执非 0 errcode（错误带 code）才是
      // 鉴权失败，按 fatal 语义置 OFFLINE 且不再重试（设计 5.10）；超时与传输错误不带
      // code，原样上抛交 core 按 retryTimes / retryInterval 重连。
      await bot.api.request(
        'aibot_subscribe',
        { bot_id: config.botId, secret: config.secret },
        Math.min(config.reply.timeoutMs, config.ws.connectTimeoutMs),
      )
    } catch (error) {
      if (error instanceof PlatformError && error.code !== undefined) {
        const fatal = new PlatformError('fatal', error.message, {
          code: error.code,
          cause: error,
          published: 'no',
        })
        this.fatal = true
        this.setStatus(Status.OFFLINE, fatal)
        throw fatal
      }
      throw error
    }
    bot.selfId = config.botId
    bot.online()
    heartbeat = setTimeout(heartbeatOnce, config.ws.heartbeatMs)
  }

  // -------------------------------------------------------------------------------------------------------------
  // Frames

  /**
   * Accept one callback frame into the intake queue and keep the queue drained. A frame leaves the queue only once
   * every session of its decode was received, or once it exhausted `ws.maxIntakeRetries`; in between a failed intake
   * keeps its frame at the head and retries instead of dropping it (design §4.2/§10). Beyond `ws.maxPendingEvents`
   * the decode pauses with a warning and the connection stays open. When the queued bytes pass `ws.maxQueueBytes` the
   * connection closes instead: the platform redelivers a dropped connection's callbacks by its own mechanism and the
   * host deduplicates by `msgid`, so an unbounded queue must never trade process memory for frame safety.
   *
   * @param frame - one parsed callback frame.
   * @param bytes - the wire size of the frame.
   * @param socket - the connection the frame arrived on (closed on the queue-byte overflow).
   */
  private enqueue(frame: WecomCallbackFrame, bytes: number, socket: WebSocket): void {
    let queuedBytes = 0
    for (const entry of this.queue) queuedBytes += entry.bytes
    if (queuedBytes + bytes > this.bot.config.ws.maxQueueBytes) {
      this.bot.ctx.logger.error('wecom intake queue holds %d bytes and the next frame of %d passes maxQueueBytes %d;'
        + ' closing the connection so the platform redelivers', queuedBytes, bytes, this.bot.config.ws.maxQueueBytes)
      socket.close(3000, 'intake queue overflow')
      return
    }
    this.queue.push({ frame, bytes, attempts: 0 })
    const limit = this.bot.config.ws.maxPendingEvents
    if (this.queue.length > limit && !this.warnedBackpressure) {
      this.warnedBackpressure = true
      this.bot.ctx.logger.warn('wecom: %d callbacks pending intake exceed maxPendingEvents %d; pausing decode, connection stays open',
        this.queue.length, limit)
    }
    this.drain()
  }

  /**
   * Admit queued callback frames one at a time. A frame is dequeued (its bytes released) only after every session of
   * its decode was received; a decode or receive failure keeps it at the head, counts the attempt and retries on the
   * singleton timer after `ws.retryInterval`. After `ws.maxIntakeRetries` consecutive failures the frame is dropped
   * with an error and the frames behind it continue: a poison frame must not starve the queue, and the connection and
   * bot status stay untouched either way. Retrying a multi-session frame receives its already-succeeded sessions
   * again — that is expected, the host deduplicates admissions by `(bot, event id)`.
   *
   * The run registers itself with the core client's {@link WsClientBase.track}, so {@link stop} waits for an
   * in-flight admission instead of abandoning it mid-receive. A `stop()` that lands while the run waits on an
   * admission bumps the generation: the run finishes that admission, then exits without touching the queue (a
   * restarted connection may have filled it) and without arming a retry timer, and hands draining over to a fresh
   * run under the new generation if frames are waiting.
   */
  private drain(): void {
    if (this.draining) return
    this.draining = true
    const epoch = this.epoch
    this.track((async () => {
      let superseded = false
      try {
        while (this.queue.length > 0) {
          if (epoch !== this.epoch) {
            superseded = true
            break
          }
          const entry = this.queue[0]
          if (entry === undefined) break
          if (await this.admit(entry, epoch) === 'retry') return
          this.warnedBackpressure = false
        }
      } finally {
        this.draining = false
      }
      // Frames enqueued while this superseded run still held the drain were declined by the re-entrancy guard;
      // relaunch under the current generation so they are not stranded until the next enqueue.
      if (superseded) this.drain()
    })())
  }

  /**
   * Decode one head frame and receive every session it decodes to. Queue mutations and the retry arm validate the
   * generation first: a run superseded by {@link stop} leaves the queue and the timer to the next connection.
   * @param entry - the current queue head.
   * @param epoch - the queue generation this drain run was started under.
   * @returns `'retry'` when the frame stays at the head for the retry timer; `'done'` when it left the queue (admitted, dropped past the retry budget, or superseded by a stop).
   */
  private async admit(entry: IntakeEntry, epoch: number): Promise<'retry' | 'done'> {
    try {
      const sessions = await this.bot.decodeEvent(entry.frame)
      for (const session of sessions) await this.bot.receive(session)
    } catch (error) {
      if (epoch !== this.epoch) return 'done'
      entry.attempts += 1
      const max = this.bot.config.ws.maxIntakeRetries
      if (entry.attempts >= max) {
        this.queue.shift()
        this.bot.ctx.logger.error('wecom dropped a callback frame after %d failed intakes (cmd %s, msgid %s): %s',
          entry.attempts, entry.frame.cmd, msgidOf(entry.frame), error)
        return 'done'
      }
      this.bot.ctx.logger.error('wecom callback intake failed (attempt %d of %d); retrying in %d ms: %s',
        entry.attempts, max, this.bot.config.ws.retryInterval, error)
      this.scheduleIntakeRetry(epoch)
      return 'retry'
    }
    if (epoch !== this.epoch) return 'done'
    this.queue.shift()
    return 'done'
  }

  /** Restart the singleton intake retry timer; a run of failed admissions never stacks retries. */
  private scheduleIntakeRetry(epoch: number): void {
    if (epoch !== this.epoch) return
    clearTimeout(this.intakeTimer)
    this.intakeTimer = setTimeout(() => {
      this.intakeTimer = undefined
      this.drain()
    }, this.bot.config.ws.retryInterval)
  }

  /**
   * Another deployment took the connection: block core reconnects, take the bot offline with the displaced error, and
   * reconnect after `ws.displacedBackoffMs` (design §4.1/§10). Disposal clears the timer.
   */
  private markDisplaced(): void {
    if (this.displaced) return
    this.displaced = true
    // 结构化标记：宿主的状态投影按 IM_DISPLACED_ERROR_CODE 识别被接管（kit 的私有
    // 约定），消息文本只进日志与状态展示，不参与识别。
    const error = new PlatformError('fatal', 'wecom: the long connection was taken over by another deployment (disconnected_event)', {
      code: IM_DISPLACED_ERROR_CODE,
    })
    this.bot.offline(error)
    this.bot.ctx.logger.error('wecom long connection displaced; reconnecting in %d ms', this.bot.config.ws.displacedBackoffMs)
    this.displacedTimer = setTimeout(() => {
      this.displacedTimer = undefined
      this.displaced = false
      if (!this.bot.isActive) this.setStatus(Status.CONNECT, undefined)
      void this.start()
    }, this.bot.config.ws.displacedBackoffMs)
  }
}

/**
 * The `msgid` of a callback frame body, for the intake drop log.
 * @param frame - the queued callback frame.
 * @returns the `msgid`, or `(none)` when the frame carries no string one.
 */
function msgidOf(frame: WecomCallbackFrame): string {
  const msgid = (frame.body as { msgid?: unknown } | undefined)?.msgid
  return typeof msgid === 'string' && msgid ? msgid : '(none)'
}

/**
 * Whether one received frame is the take-over notice (`aibot_event_callback` carrying `disconnected_event`).
 * @param frame - the parsed receipt or callback frame.
 * @returns whether it is a `disconnected_event`.
 */
function isDisplaced(frame: WecomReceipt | WecomCallbackFrame): boolean {
  if ('errcode' in frame) return false
  const event = (frame.body as { event?: { eventtype?: unknown } } | undefined)?.event
  return event?.eventtype === 'disconnected_event'
}
