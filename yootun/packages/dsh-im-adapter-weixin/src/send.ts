/**
 * 出站发送层（设计规格 5.7 / 4.4）：`sendPayload` 只接受私聊目标，从 referrer
 * 或运行态文件取回复上下文凭证，经每用户一把串行队列 + 分钟 / 小时两个令牌桶
 * 限速后调用 api。文本走 `api.sendText`（仅对 `network-error` 重试）；图片与
 * 文件走 `api.sendMessageWithMedia`——媒体上传已由 prepare 阶段完成，这里的
 * 最终发送步骤不重试：`timeout` / `network-error` / 5xx 都可能已送达，失败的
 * 投递结果由 `classify()` 以 `published: 'unknown'` 报告（`artifact-delivery-
 * uncertain` 口径，core 既有约定），不盲目重发。预计等待超过 `queueTimeoutMs`
 * 或排队超过 `maxQueued` 按 `rate-limit` 拒绝，交由 core 降级；队列空且两桶回
 * 满的 gate 在下一次新建 gate 时回收，gate 数不随用户总数增长。发送前后经
 * `typing` 挂点暂停与恢复输入状态（真实实现见 `src/typing.ts`）。与企微适配器的
 * `SendGate` 同构（适配器之间不互相 import；第三个适配器需要时下沉到
 * `dsh-im-kit`）。
 * @module @yootun/cordis-plugin-im-adapter-weixin/send
 */
import { randomUUID } from 'node:crypto'
import {
  PlatformError, type SendContext, type SentPart, type Target,
} from '@deepseek-ai/cordis-plugin-im-core'
import { mediaObjectOf, type WeixinSendMedia } from './prepare.ts'
import type { WeixinBot } from './bot.ts'
import { type WeixinReferrer } from './decode.ts'

/** One serialized platform message as this stage sends it. */
export type WeixinPayload =
  | { kind: 'text'; text: string }
  | { kind: 'image'; media: string; midSize: number }
  | { kind: 'file'; media: string; name: string; size: number }

/** The input-status seam a send is bracketed with (the real typing service implements it). */
export interface WeixinTypingSeam {
  /** Stop the "typing" indicator of one user before the send request goes out. */
  suspend(userId: string): void
  /** Resume the indicator after the send settled, when the turn is still running. */
  resume(userId: string): void
}

/** The typing seam that does nothing (tests swap in a recorder around the real service). */
export const noopTypingSeam: WeixinTypingSeam = {
  suspend: () => {},
  resume: () => {},
}

/**
 * Narrow an unknown `Target.referrer` to this adapter's own referrer. Anything
 * that is not a version-1 message frame of this adapter is treated as no
 * referrer at all (design spec §3: outbound only trusts `v === 1` and
 * `kind === 'message'`).
 * @param value - whatever the target carries.
 * @returns the referrer, or `undefined`.
 */
export function readWeixinReferrer(value: unknown): WeixinReferrer | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const candidate = value as Partial<WeixinReferrer>
  if (candidate.v !== 1 || candidate.kind !== 'message') return undefined
  if (typeof candidate.messageId !== 'string' || candidate.messageId === '') return undefined
  if (typeof candidate.userId !== 'string' || candidate.userId === '') return undefined
  if (candidate.contextToken !== undefined && (typeof candidate.contextToken !== 'string' || candidate.contextToken === '')) {
    return undefined
  }
  return candidate as WeixinReferrer
}

/**
 * Narrow a mode payload to one body this stage can send (design spec §5.7).
 * A media payload's `media` string is the JSON `upload()` resolved; it is
 * parsed here so a corrupted key fails loudly instead of corrupting the
 * platform message.
 * @param payload - whatever the mode serialized.
 * @returns the payload, narrowed field by field.
 * @throws PlatformError `invalid` for a payload the send stage cannot use.
 */
export function asPayload(payload: unknown): WeixinPayload {
  if (typeof payload !== 'object' || payload === null) {
    throw new PlatformError('invalid', 'weixin: sendPayload expects one { kind, … } payload object', { published: 'no' })
  }
  const candidate = payload as Partial<WeixinPayload>
  if (candidate.kind === 'text') {
    if (typeof candidate.text !== 'string') {
      throw new PlatformError('invalid', 'weixin: the text payload carries no usable text', { published: 'no' })
    }
    return { kind: 'text', text: candidate.text }
  }
  if (candidate.kind === 'image') {
    if (typeof candidate.media !== 'string' || candidate.media === '' || typeof candidate.midSize !== 'number'
      || !Number.isSafeInteger(candidate.midSize) || candidate.midSize < 0) {
      throw new PlatformError('invalid', 'weixin: the image payload carries no usable media object or mid_size', { published: 'no' })
    }
    return { kind: 'image', media: candidate.media, midSize: candidate.midSize }
  }
  if (candidate.kind === 'file') {
    if (typeof candidate.media !== 'string' || candidate.media === '' || typeof candidate.name !== 'string'
      || candidate.name === '' || typeof candidate.size !== 'number' || !Number.isSafeInteger(candidate.size)
      || candidate.size < 0) {
      throw new PlatformError('invalid', 'weixin: the file payload carries no usable media object, name or size', { published: 'no' })
    }
    return { kind: 'file', media: candidate.media, name: candidate.name, size: candidate.size }
  }
  throw new PlatformError('invalid', `weixin: the ${String(candidate.kind)} payload is not one this stage sends`, { published: 'no' })
}

/** The `item_list` entry of one media payload (design spec §4.4). */
function itemListOf(body: WeixinPayload, media: WeixinSendMedia): Record<string, unknown>[] {
  if (body.kind === 'image') {
    return [{ type: 2, image_item: { media, mid_size: body.midSize } }]
  }
  if (body.kind === 'file') {
    return [{ type: 4, file_item: { media, file_name: body.name, len: String(body.size) } }]
  }
  return [{ type: 1, text_item: { text: body.text } }]
}

/** Strip the chat-key prefix and read the platform user id of a direct chat. */
function userIdOf(target: Target): string {
  const id = target.chat.id
  if (!id.startsWith('user:')) {
    throw new PlatformError('invalid', `weixin: chat id "${id}" carries no user: prefix`, { published: 'no' })
  }
  return id.slice('user:'.length)
}

/** The client id of one send (`yootun-weixin-<uuid>`; kept across network-error retries). */
function clientIdOf(): string {
  return `yootun-weixin-${randomUUID()}`
}

/**
 * Invoke one send-observer callback, absorbing its failures: the observer only
 * reads, so a throwing callback drops that timing point while the send itself
 * and its receipt stay untouched. The diagnostic names the hook and the error
 * kind only — no payload text, no user identity.
 */
function observeSendPoint(hook: keyof WeixinSendObserver, notify: () => void): void {
  try {
    notify()
  } catch (observerFailed) {
    console.warn(`weixin send observer ${hook} failed (${observerFailed instanceof Error ? observerFailed.name : typeof observerFailed}); the timing point is dropped`)
  }
}

/**
 * Publish one serialized payload (design spec §5.7): direct chats only, the
 * context token from the referrer or the runtime state, every platform call
 * through the per-user serial queue and token buckets, the typing indicator
 * suspended around the request. Text is retried on a `network-error` only
 * (the platform may have received it); a media send is never retried — its
 * uncertain outcomes report through `classify()` as `published: 'unknown'`.
 * The part id is the `client_id` the request carried.
 * @param bot - the adapter (its API, gate, state and typing seam).
 * @param payload - the mode's payload.
 * @param target - target chat with its optional referrer.
 * @param ctx - part index and options (the abort signal bounds the request).
 * @returns the published part with the adapter referrer of the reply context.
 */
export async function sendPayload(bot: WeixinBot, payload: unknown, target: Target, ctx: SendContext): Promise<SentPart> {
  const body = asPayload(payload)
  if (target.chat.type !== 'direct') {
    throw new PlatformError('invalid', `weixin: chat type "${String(target.chat.type)}" cannot be sent to (direct chats only)`, {
      published: 'no',
    })
  }
  const userId = userIdOf(target)
  const referrer = readWeixinReferrer(target.referrer)
  const contextToken = referrer?.contextToken ?? bot.state?.contextTokenFor(userId)
  const clientId = clientIdOf()
  const observer = bot.sendGate.sendObserver
  bot.typing.suspend(userId)
  try {
    observeSendPoint('onGateEnter', () => observer?.onGateEnter(userId, clientId))
    await bot.sendGate.run(`user:${userId}`, async () => {
      observeSendPoint('onGateAdmit', () => observer?.onGateAdmit(userId, clientId))
      // 最终发送步骤不重试（设计规格 4.4 / 5.7）：文本的重试在 api.sendText 内
      // （仅 network-error）；媒体的 sendMessageWithMedia 一次发出。
      if (body.kind === 'text') {
        observeSendPoint('onApiStart', () => observer?.onApiStart(userId, clientId, 'text'))
        return await bot.api.sendText({
          toUserId: userId,
          text: body.text,
          ...(contextToken !== undefined ? { contextToken } : {}),
          clientId,
        }, ctx.options.signal)
      }
      const media = mediaObjectOf(body.media)
      observeSendPoint('onApiStart', () => observer?.onApiStart(userId, clientId, body.kind))
      return await bot.api.sendMessageWithMedia({
        toUserId: userId,
        clientId,
        itemList: itemListOf(body, media),
        ...(contextToken !== undefined ? { contextToken } : {}),
      }, ctx.options.signal)
    })
  } finally {
    bot.typing.resume(userId)
  }
  return {
    id: clientId,
    kind: body.kind,
    time: Date.now(),
    referrer: {
      v: 1,
      kind: 'message',
      messageId: clientId,
      userId,
      ...(contextToken !== undefined ? { contextToken } : {}),
    } satisfies WeixinReferrer,
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Send-stage timing seam (实施单 §3.1：仅在既有信号无法测量时增可选计时观察点)

/**
 * One send's in-adapter timing points, for latency benchmarking only. The
 * observer never influences behavior: production gates carry none, a registered
 * observer only reads (the caller timestamps each callback), and a throwing
 * callback drops only its timing point — the send and its receipt are untouched.
 */
export interface WeixinSendObserver {
  /**
   * The send entered `sendGate.run` (the per-user queue).
   * @param userId - the platform user key the queue buckets by.
   * @param clientId - the client id this send carries.
   * @returns nothing。
   */
  onGateEnter(userId: string, clientId: string): void
  /**
   * The send obtained a queue slot and both tokens (the task starts).
   * @param userId - the platform user key the queue buckets by.
   * @param clientId - the client id this send carries.
   * @returns nothing。
   */
  onGateAdmit(userId: string, clientId: string): void
  /**
   * The adapter is about to call the platform API (`sendText`/`sendMessageWithMedia`).
   * @param userId - the platform user key the queue buckets by.
   * @param clientId - the client id this send carries.
   * @param kind - the payload kind about to go out.
   * @returns nothing。
   */
  onApiStart(userId: string, clientId: string, kind: WeixinPayload['kind']): void
}

// ---------------------------------------------------------------------------------------------------------------
// Per-user serial queue + token buckets

/** One user's gate: the serial chain, the queue depth and the two refill buckets. */
interface UserGate {
  chain: Promise<unknown>
  queued: number
  minuteTokens: number
  hourTokens: number
  refilledAt: number
}

/**
 * Serial queue + token buckets per user (design spec §5.7): the buckets refill
 * at the configured per-minute and per-hour rates, and an enqueue whose
 * predicted wait exceeds `queueTimeoutMs` — or whose queue is already at
 * `maxQueued` — fails `rate-limit` before any request is written. An idle gate
 * — nothing queued, both buckets refilled to their caps — is reclaimed when the
 * next user needs a new gate, so the gate count does not grow with the number
 * of users ever seen; a reclaimed gate equals a fresh one (both buckets full),
 * so reclamation changes no observable send behavior.
 */
export class SendGate {
  private readonly gates = new Map<string, UserGate>()
  private readonly rate: { perMinute: number; perHour: number; maxQueued: number; queueTimeoutMs: number }
  private readonly clock: () => number
  /**
   * In-adapter timing observer of the sends running through this gate
   * (`gate_enter` / `gate_admit` / `api_start`, keyed by client id). A latency
   * benchmark attaches one to the bot it boots; production gates keep it
   * unset, and the observer only reads — it never influences the send.
   */
  sendObserver: WeixinSendObserver | undefined = undefined

  constructor(
    rate: { perMinute: number; perHour: number; maxQueued: number; queueTimeoutMs: number },
    clock: () => number = Date.now,
  ) {
    this.rate = rate
    this.clock = clock
  }

  /** The number of live per-user gates (observability for tests and monitoring; the map itself stays private). */
  get gateCount(): number {
    return this.gates.size
  }

  /**
   * Run one platform call on the user's serial queue.
   * @param userId - the user key the queue buckets by.
   * @param task - the call; started once the buckets have a token.
   * @returns whatever `task` resolves with.
   * @throws PlatformError `rate-limit` when the queue is full or the predicted wait exceeds the timeout.
   */
  run<T>(userId: string, task: () => Promise<T>): Promise<T> {
    const gate = this.gate(userId)
    if (gate.queued >= this.rate.maxQueued) {
      return Promise.reject(this.rateLimit(`user ${userId} already has ${gate.queued} sends queued (max ${this.rate.maxQueued})`))
    }
    const wait = this.predictedWait(gate)
    if (wait > this.rate.queueTimeoutMs) {
      return Promise.reject(this.rateLimit(`user ${userId} rate limit: the next token arrives in ${Math.ceil(wait)} ms`
        + ` (queue wait cap ${this.rate.queueTimeoutMs} ms)`))
    }
    const enqueuedAt = this.clock()
    gate.queued += 1
    const run: Promise<T> = gate.chain.then(async () => {
      await this.awaitToken(userId, enqueuedAt)
      return await task()
    })
    gate.chain = run.catch(() => {})
    return run.finally(() => {
      gate.queued -= 1
    })
  }

  /** Predicted wait (ms) of one more send: until both buckets hold a token. */
  private predictedWait(gate: UserGate): number {
    this.refill(gate)
    const minuteWait = (1 - gate.minuteTokens) * (60_000 / this.rate.perMinute)
    const hourWait = (1 - gate.hourTokens) * (3_600_000 / this.rate.perHour)
    return Math.max(0, minuteWait, hourWait)
  }

  /** Sleep until a token is available; the enqueue-time timeout bounds the real wait too. */
  private async awaitToken(userId: string, enqueuedAt: number): Promise<void> {
    for (;;) {
      const gate = this.gate(userId)
      this.refill(gate)
      if (gate.minuteTokens >= 1 && gate.hourTokens >= 1) {
        gate.minuteTokens -= 1
        gate.hourTokens -= 1
        return
      }
      if (this.clock() - enqueuedAt > this.rate.queueTimeoutMs) {
        throw this.rateLimit(`user ${userId} rate limit: no token within ${this.rate.queueTimeoutMs} ms`)
      }
      const wait = Math.min(
        50,
        Math.max(1, Math.ceil(Math.min(
          (1 - gate.minuteTokens) * (60_000 / this.rate.perMinute),
          (1 - gate.hourTokens) * (3_600_000 / this.rate.perHour),
        ))),
      )
      await new Promise(resolve => setTimeout(resolve, wait))
    }
  }

  /** Top both buckets up to their caps at their refill rates (fractional tokens). */
  private refill(gate: UserGate): void {
    const now = this.clock()
    const elapsed = Math.max(0, now - gate.refilledAt)
    gate.minuteTokens = Math.min(this.rate.perMinute, gate.minuteTokens + (elapsed / 60_000) * this.rate.perMinute)
    gate.hourTokens = Math.min(this.rate.perHour, gate.hourTokens + (elapsed / 3_600_000) * this.rate.perHour)
    gate.refilledAt = now
  }

  private gate(userId: string): UserGate {
    let gate = this.gates.get(userId)
    if (!gate) {
      this.sweepIdleGates()
      gate = { chain: Promise.resolve(), queued: 0, minuteTokens: this.rate.perMinute, hourTokens: this.rate.perHour, refilledAt: this.clock() }
      this.gates.set(userId, gate)
    }
    return gate
  }

  /**
   * Reclaim the idle gates: nothing queued and both buckets back at their caps
   * (after a refill). Runs on the caller's clock at every new-gate creation —
   * no timer; the walk costs O(live gates) per creation and amortizes to O(1)
   * per send. Reclamation equals a fresh gate (both buckets full), so dropping
   * one is unobservable to a later send of its user.
   */
  private sweepIdleGates(): void {
    for (const [userId, gate] of this.gates) {
      this.refill(gate)
      if (gate.queued === 0 && gate.minuteTokens >= this.rate.perMinute && gate.hourTokens >= this.rate.perHour) {
        this.gates.delete(userId)
      }
    }
  }

  private rateLimit(message: string): PlatformError {
    return new PlatformError('rate-limit', `weixin: ${message}`, { published: 'no' })
  }
}
