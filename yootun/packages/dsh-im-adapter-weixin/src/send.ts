/**
 * 出站发送层（设计规格 5.7）：`sendPayload` 只接受私聊目标，从 referrer 或运
 * 行态文件取回复上下文凭证，经每用户一把串行队列 + 分钟 / 小时两个令牌桶限速
 * 后调用 `api.sendText`。预计等待超过 `queueTimeoutMs` 或排队超过 `maxQueued`
 * 按 `rate-limit` 拒绝，交由 core 降级；队列空且两桶回满的 gate 在下一次新建
 * gate 时回收，gate 数不随用户总数增长。发送前后经 `typing` 挂点暂停与恢复输
 * 入状态（工单 M1 为空实现，M2 接真实实现）。图片 / 文件 payload 随工单 M2 落
 * 地。与企微适配器的 `SendGate` 同构（适配器之间不互相 import；第三个适配器
 * 需要时下沉到 `dsh-im-kit`）。
 * @module @yootun/cordis-plugin-im-adapter-weixin/send
 */
import { randomUUID } from 'node:crypto'
import {
  PlatformError, type SendContext, type SentPart, type Target,
} from '@deepseek-ai/cordis-plugin-im-core'
import type { WeixinBot } from './bot.ts'
import { type WeixinReferrer } from './decode.ts'

/** One serialized platform message as this stage sends it. Image / file payloads land with work order M2. */
export type WeixinPayload =
  | { kind: 'text'; text: string }
  | { kind: 'image'; media: string; midSize: number }
  | { kind: 'file'; media: string; name: string; size: number }

/** The input-status seam a send is bracketed with (a no-op until work order M2 wires the real typing service). */
export interface WeixinTypingSeam {
  /** Stop the "typing" indicator of one user before the send request goes out. */
  suspend(userId: string): void
  /** Resume the indicator after the send settled, when the turn is still running. */
  resume(userId: string): void
}

/** The typing seam that does nothing (work order M1). */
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
 * Narrow a mode payload to the text body this stage sends; image / file
 * payloads are refused until work order M2 implements their upload-and-send path.
 * @param payload - whatever the mode serialized.
 * @returns the text payload.
 * @throws PlatformError `invalid` for a payload this build stage cannot send.
 */
export function asPayload(payload: unknown): WeixinPayload & { kind: 'text' } {
  if (typeof payload !== 'object' || payload === null) {
    throw new PlatformError('invalid', 'weixin: sendPayload expects one { kind, … } payload object', { published: 'no' })
  }
  const candidate = payload as Partial<WeixinPayload>
  if (candidate.kind !== 'text') {
    throw new PlatformError('invalid', `weixin: the ${String(candidate.kind)} payload needs the media upload path (media upload lands with work order M2)`, {
      published: 'no',
    })
  }
  if (typeof candidate.text !== 'string') {
    throw new PlatformError('invalid', 'weixin: the text payload carries no usable text', { published: 'no' })
  }
  return { kind: 'text', text: candidate.text }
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
 * Publish one serialized payload (design spec §5.7): direct chats only, the
 * context token from the referrer or the runtime state, every platform call
 * through the per-user serial queue and token buckets, the typing indicator
 * suspended around the request. The part id is the `client_id` the request
 * carried.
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
  bot.typing.suspend(userId)
  try {
    await bot.sendGate.run(`user:${userId}`, async () =>
      await bot.api.sendText({
        toUserId: userId,
        text: body.text,
        ...(contextToken !== undefined ? { contextToken } : {}),
        clientId,
      }, ctx.options.signal))
  } finally {
    bot.typing.resume(userId)
  }
  return {
    id: clientId,
    kind: 'text',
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
