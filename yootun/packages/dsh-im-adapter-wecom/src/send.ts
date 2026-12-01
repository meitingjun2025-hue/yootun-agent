/**
 * 出站发送层（设计规格 5.6/5.3）：`sendPayload` 读 referrer 选择被动回复
 * （`aibot_respond_msg`，透传回调 `req_id`）或主动推送（`aibot_send_msg`），
 * `editPayload` 只服务流式部件与 5 秒内的卡片点击更新，`deletePart` 以
 * `finish=true` 收尾流式部件、其余报 `not-found`（平台无撤回命令）。每个会话
 * 一把串行队列 + 一个双桶令牌桶（每分钟 / 每小时），预计等待超过
 * `rate.queueTimeoutMs` 或排队超过 `rate.maxQueued` 时按 `rate-limit` 拒绝，
 * 交由 core 降级；队列空且两桶回满的 gate 在下一次新建 gate 时回收，gate 数
 * 不随聊天总数增长。被动回复被平台按 `req_id` 过期拒收时重试一次主动推送。
 * @module @yootun/cordis-plugin-im-adapter-wecom/send
 */
import {
  PlatformError, type MessageHandle, type SendContext, type SentPart, type Target,
} from '@deepseek-ai/cordis-plugin-im-core'
import type { WecomBot } from './bot.ts'

/** 卡片点击更新的平台窗口：事件回调后 5 秒内。 */
export const CARD_UPDATE_WINDOW_MS = 5_000

/** `deletePart` 追加在流式部件终态后的续接提示（终态内容不再可更新）。 */
export const CONTINUATION_HINT = '\n\n[回答继续，见下一条消息]'

/** One serialized platform message as this stage sends it (design spec §5.6). */
export type WecomPayload =
  | { msgtype: 'markdown'; markdown: { content: string } }
  | { msgtype: 'image'; image: { media_id: string } }
  | { msgtype: 'file'; file: { media_id: string } }
  | { msgtype: 'template_card'; template_card: Record<string, unknown> }
  | { msgtype: 'stream'; stream: { id: string; finish: boolean; content: string } }

/** Adapter-private inbound context a passive reply rides on (design spec §3). */
export interface WecomReferrer {
  v: 1
  kind: 'message' | 'card'
  /** The callback's `req_id`; a passive reply echoes it so the platform correlates the answer. */
  reqId: string
  chatType: 'single' | 'group'
  /** Raw platform chat id (`chatid` of a group, `userid` of a single chat). */
  chatId: string
  userid: string
  /** Message id of a message callback; the `task_id` of a card click. */
  msgid: string
  /** Decode time (ms epoch); the reply window is measured from here. */
  at: number
  /** `task_id` of a card click, duplicated from `msgid` for readable edits. */
  taskId?: string
}

/**
 * Narrow an unknown `Target.referrer` to this adapter's own referrer. Anything
 * that is not a version-1 frame of this adapter is treated as no referrer at
 * all (design spec §3: outbound only trusts `v === 1`).
 * @param value - whatever the target carries.
 * @returns the referrer, or `undefined`.
 */
export function readWecomReferrer(value: unknown): WecomReferrer | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const candidate = value as Partial<WecomReferrer>
  if (candidate.v !== 1 || (candidate.kind !== 'message' && candidate.kind !== 'card')) return undefined
  if (typeof candidate.reqId !== 'string' || !candidate.reqId) return undefined
  if (candidate.chatType !== 'single' && candidate.chatType !== 'group') return undefined
  if (typeof candidate.chatId !== 'string' || !candidate.chatId) return undefined
  if (typeof candidate.userid !== 'string' || !candidate.userid) return undefined
  if (typeof candidate.msgid !== 'string' || !candidate.msgid) return undefined
  if (typeof candidate.at !== 'number' || !Number.isFinite(candidate.at)) return undefined
  return candidate as WecomReferrer
}

/**
 * Whether `referrer` still allows a passive reply (`aibot_respond_msg`): a
 * message callback of version 1 inside `windowMs` of its arrival.
 * @param value - whatever the target carries.
 * @param windowMs - the passive-reply window (`reply.windowMs`).
 * @param now - current time in ms epoch.
 * @returns the referrer when a passive reply may be attempted.
 */
export function passiveReferrer(value: unknown, windowMs: number, now: number): WecomReferrer | undefined {
  const referrer = readWecomReferrer(value)
  if (referrer?.kind !== 'message') return undefined
  if (now - referrer.at >= windowMs) return undefined
  return referrer
}

/** Strip the chat-key prefix (`group:` / `user:`) and read the `chat_type` the platform wants. */
function activeChatOf(target: Target): { chatid: string; chat_type: 1 | 2 } {
  const id = target.chat.id
  if (id.startsWith('group:')) return { chatid: id.slice('group:'.length), chat_type: 2 }
  if (id.startsWith('user:')) return { chatid: id.slice('user:'.length), chat_type: 1 }
  throw new PlatformError('invalid', `wecom: chat id "${id}" carries neither the group: nor the user: prefix`, {
    published: 'no',
  })
}

/**
 * Narrow a mode payload to one request body of this adapter.
 * @param payload - whatever the mode serialized.
 * @returns the payload.
 * @throws PlatformError `invalid` for a payload this adapter cannot send.
 */
export function asPayload(payload: unknown): WecomPayload {
  if (typeof payload !== 'object' || payload === null || typeof (payload as WecomPayload).msgtype !== 'string') {
    throw new PlatformError('invalid', 'wecom: sendPayload expects one { msgtype, … } request body', { published: 'no' })
  }
  const candidate = payload as WecomPayload
  switch (candidate.msgtype) {
    case 'markdown':
      if (typeof candidate.markdown?.content !== 'string') throw payloadFault('markdown')
      return candidate
    case 'image':
      if (typeof candidate.image?.media_id !== 'string') throw payloadFault('image')
      return candidate
    case 'file':
      if (typeof candidate.file?.media_id !== 'string') throw payloadFault('file')
      return candidate
    case 'template_card':
      if (typeof candidate.template_card !== 'object' || candidate.template_card === null) throw payloadFault('template_card')
      return candidate
    case 'stream':
      if (typeof candidate.stream?.id !== 'string' || typeof candidate.stream.finish !== 'boolean'
        || typeof candidate.stream.content !== 'string') throw payloadFault('stream')
      return candidate
    default:
      throw new PlatformError('invalid', `wecom: the payload carries an unknown msgtype "${String((candidate as { msgtype: unknown }).msgtype)}"`, {
        published: 'no',
      })
  }
}

/** One `invalid` refusal for a payload whose kind field is missing or mistyped. */
function payloadFault(msgtype: string): PlatformError {
  return new PlatformError('invalid', `wecom: the ${msgtype} payload carries no usable ${msgtype} object`, {
    published: 'no',
  })
}

/** The `body` of one command frame: the payload fields, plus the addressing of an active push. */
function bodyOf(payload: WecomPayload, active?: { chatid: string; chat_type: 1 | 2 }): Record<string, unknown> {
  const body: Record<string, unknown> = { ...payload as Record<string, unknown> }
  if (active) Object.assign(body, active)
  return body
}

/** The part id of a publication: the stream id of a streamed reply, else the `req_id` the receipt answers. */
function partIdOf(payload: WecomPayload, reqId: string): string {
  return payload.msgtype === 'stream' ? payload.stream.id : reqId
}

/**
 * Publish one serialized payload (design spec §5.6): passive within the reply
 * window, active otherwise; every platform call goes through the per-chat
 * serial queue and token buckets. A passive reply the platform refuses as
 * expired (`req_id` gone) retries once as an active push.
 * @param bot - the adapter (its command channel, rate gate and configuration).
 * @param payload - the mode's payload.
 * @param target - target chat with its optional referrer.
 * @param _ctx - part index and options (single-command bodies carry no per-part state).
 * @returns the published part; `id` is the stream id of a streamed reply, else the `req_id` used.
 */
export async function sendPayload(bot: WecomBot, payload: unknown, target: Target, _ctx: SendContext): Promise<SentPart> {
  const body = asPayload(payload)
  const passive = passiveReferrer(target.referrer, bot.config.reply.windowMs, Date.now())
  const chat = target.chat.id
  const active = passive ? undefined : activeChatOf(target)
  const receipt = await bot.sendGate.run<unknown>(chat, async () => {
    if (passive) {
      try {
        return await bot.api.request('aibot_respond_msg', bodyOf(body), bot.config.reply.timeoutMs, passive.reqId)
      } catch (error) {
        if (PlatformError.is(error) && error.kind === 'not-found') return retryActive(bot, body, target)
        throw error
      }
    }
    return await bot.api.request('aibot_send_msg', bodyOf(body, active), bot.config.reply.timeoutMs)
  })
  return {
    id: partIdOf(body, passive?.reqId ?? 'wecom'),
    kind: body.msgtype,
    time: Date.now(),
    ...passive ? { referrer: passive } : {},
    raw: receipt,
  }
}

/** Retry one expired passive reply once as an active push (design spec §10). */
async function retryActive(bot: WecomBot, payload: WecomPayload, target: Target): Promise<unknown> {
  return await bot.api.request('aibot_send_msg', bodyOf(payload, activeChatOf(target)), bot.config.reply.timeoutMs)
}

/**
 * Edit one published part. The platform supports exactly two edits: a streamed
 * reply keeps refreshing through `aibot_respond_msg` (`finish: false`), and a
 * clicked template card may be rewritten within 5 s of the click through
 * `aibot_respond_update_msg`. Everything else is refused: the platform cannot
 * rewrite a delivered markdown or media message.
 * @param bot - the adapter.
 * @param part - the published part to rewrite (its `referrer` carries the reply context).
 * @param payload - the new payload.
 * @param handle - the message the part belongs to (its `state` carries the stream bookkeeping).
 * @param _signal - cancellation (unused: one command, bounded by `reply.timeoutMs`).
 */
export async function editPayload(
  bot: WecomBot,
  part: SentPart,
  payload: unknown,
  handle: MessageHandle,
  _signal?: AbortSignal,
): Promise<void> {
  const body = asPayload(payload)
  if (body.msgtype === 'stream') {
    const state = streamStateOf(handle)
    if (state?.finished) return
    const referrer = readWecomReferrer(part.referrer)
    if (referrer?.kind !== 'message') {
      throw new PlatformError('invalid', 'wecom: a streamed reply needs the message referrer of its opening callback', {
        published: 'no',
      })
    }
    const id = state?.streamId ?? body.stream.id
    await sendStreamFrame(bot, referrer, id, body.stream.finish, body.stream.content)
    if (body.stream.finish && state) state.finished = true
    return
  }
  if (body.msgtype === 'template_card') {
    const referrer = readWecomReferrer(part.referrer)
    if (referrer?.kind !== 'card' || Date.now() - referrer.at >= CARD_UPDATE_WINDOW_MS) {
      throw new PlatformError('invalid', 'wecom: a template card can only be rewritten within 5 s of its click event', {
        published: 'no',
      })
    }
    const card = { ...body.template_card, task_id: referrer.taskId ?? referrer.msgid }
    await bot.sendGate.run(chatKeyOf(referrer), () =>
      bot.api.request('aibot_respond_update_msg', {
        response_type: 'update_template_card',
        template_card: card,
      }, bot.config.reply.timeoutMs, referrer.reqId))
    return
  }
  throw new PlatformError('invalid', `wecom: the platform edits streamed replies and clicked cards only, not ${body.msgtype}`, {
    published: 'no',
  })
}

/** The chat key a referrer belongs to (the same key `decode.ts` builds chat refs from). */
function chatKeyOf(referrer: WecomReferrer): string {
  return referrer.chatType === 'group' ? `group:${referrer.chatId}` : `user:${referrer.userid}`
}

/** Write one stream frame through the passive command, serialized by the chat's queue. */
async function sendStreamFrame(
  bot: WecomBot,
  referrer: WecomReferrer,
  streamId: string,
  finish: boolean,
  content: string,
): Promise<void> {
  await bot.sendGate.run(chatKeyOf(referrer), () =>
    bot.api.request('aibot_respond_msg', {
      msgtype: 'stream',
      stream: { id: streamId, finish, content },
    }, bot.config.reply.timeoutMs, referrer.reqId))
}

/**
 * End one part. A streamed part is finished in place (`finish: true`, the
 * continuation hint appended) because the platform has no delete command; the
 * scheduler's recall-and-resend turns that into "old bubble settles, final
 * answer arrives as a fresh message". Every other kind is `not-found`.
 * @param bot - the adapter.
 * @param part - the part to end.
 * @param handle - the message the part belongs to.
 */
export async function deletePart(bot: WecomBot, part: SentPart, handle: MessageHandle): Promise<void> {
  if (part.kind !== 'stream') {
    throw new PlatformError('not-found', 'wecom: the platform has no delete command', { published: 'no' })
  }
  const state = streamStateOf(handle)
  const referrer = readWecomReferrer(part.referrer)
  if (!state || referrer?.kind !== 'message' || state.finished) {
    throw new PlatformError('not-found', `wecom: the streamed reply ${part.id} has no live stream to finish`, {
      published: 'no',
    })
  }
  await sendStreamFrame(bot, referrer, state.streamId, true, state.lastContent + CONTINUATION_HINT)
  state.finished = true
}

/** The typed stream bookkeeping a part's handle may carry (written by `stream.ts`). */
export interface WecomStreamState {
  /** First-frame time (ms epoch); `stream.rotateAfterMs` counts from here. */
  openedAt: number
  /** The platform `stream.id` this reply refreshes. */
  streamId: string
  /** The message referrer every frame of this stream echoes. */
  frame: WecomReferrer
  /** Content of the last accepted frame (`deletePart` appends its hint to it). */
  lastContent: string
  /** Set once `finish: true` was accepted; a finished stream is immutable. */
  finished: boolean
}

/**
 * Read the stream state of a handle.
 * @param handle - the message handle.
 * @returns the state, or `undefined` when the handle was not opened by the stream driver.
 */
export function streamStateOf(handle: MessageHandle): WecomStreamState | undefined {
  const state = handle.state
  if (typeof state !== 'object' || state === null) return undefined
  const candidate = state as Partial<WecomStreamState>
  if (typeof candidate.openedAt !== 'number' || typeof candidate.streamId !== 'string'
    || typeof candidate.lastContent !== 'string' || typeof candidate.finished !== 'boolean'
    || readWecomReferrer(candidate.frame) === undefined) return undefined
  return candidate as WecomStreamState
}

// ---------------------------------------------------------------------------------------------------------------
// Per-chat serial queue + token buckets

/** One chat's gate: the serial chain, the queue depth and the two refill buckets. */
interface ChatGate {
  chain: Promise<unknown>
  queued: number
  minuteTokens: number
  hourTokens: number
  refilledAt: number
}

/**
 * Serial queue + token buckets per chat (design spec §5.6): streams and plain
 * messages share one queue, the buckets refill at the configured per-minute
 * and per-hour rates, and an enqueue whose predicted wait exceeds
 * `queueTimeoutMs` — or whose queue is already at `maxQueued` — fails
 * `rate-limit` before any frame is written. An idle gate — nothing queued,
 * both buckets refilled to their caps — is reclaimed when the next chat needs
 * a new gate, so the gate count does not grow with the number of chats ever
 * seen; a reclaimed gate equals a fresh one (both buckets full), so
 * reclamation changes no observable send behavior.
 */
export class SendGate {
  private readonly gates = new Map<string, ChatGate>()
  private readonly rate: { perMinute: number; perHour: number; maxQueued: number; queueTimeoutMs: number }
  private readonly clock: () => number

  constructor(
    rate: { perMinute: number; perHour: number; maxQueued: number; queueTimeoutMs: number },
    clock: () => number = Date.now,
  ) {
    this.rate = rate
    this.clock = clock
  }

  /** The number of live per-chat gates (observability for tests and monitoring; the map itself stays private). */
  get gateCount(): number {
    return this.gates.size
  }

  /** Tokens available right now in each bucket (the stream budget reads both). */
  tokensOf(chatId: string): { minute: number; hour: number } {
    const gate = this.gate(chatId)
    this.refill(gate)
    return { minute: gate.minuteTokens, hour: gate.hourTokens }
  }

  /** Tokens available right now in the tighter of the two buckets (the stream budget's floor). */
  updatesLeft(chatId: string): number {
    const tokens = this.tokensOf(chatId)
    return Math.floor(Math.min(tokens.minute, tokens.hour))
  }

  /**
   * Run one platform call on the chat's serial queue.
   * @param chatId - the chat key the queue buckets by.
   * @param task - the call; started once the buckets have a token.
   * @returns whatever `task` resolves with.
   * @throws PlatformError `rate-limit` when the queue is full or the predicted wait exceeds the timeout.
   */
  run<T>(chatId: string, task: () => Promise<T>): Promise<T> {
    const gate = this.gate(chatId)
    if (gate.queued >= this.rate.maxQueued) {
      return Promise.reject(this.rateLimit(`chat ${chatId} already has ${gate.queued} sends queued (max ${this.rate.maxQueued})`))
    }
    const wait = this.predictedWait(gate)
    if (wait > this.rate.queueTimeoutMs) {
      return Promise.reject(this.rateLimit(`chat ${chatId} rate limit: the next token arrives in ${Math.ceil(wait)} ms`
        + ` (queue wait cap ${this.rate.queueTimeoutMs} ms)`))
    }
    const enqueuedAt = this.clock()
    gate.queued += 1
    const run: Promise<T> = gate.chain.then(async () => {
      await this.awaitToken(chatId, enqueuedAt)
      return await task()
    })
    gate.chain = run.catch(() => {})
    return run.finally(() => {
      gate.queued -= 1
    })
  }

  /** Predicted wait (ms) of one more send: until both buckets hold a token. */
  private predictedWait(gate: ChatGate): number {
    this.refill(gate)
    const minuteWait = (1 - gate.minuteTokens) * (60_000 / this.rate.perMinute)
    const hourWait = (1 - gate.hourTokens) * (3_600_000 / this.rate.perHour)
    return Math.max(0, minuteWait, hourWait)
  }

  /** Sleep until a token is available; the enqueue-time timeout bounds the real wait too. */
  private async awaitToken(chatId: string, enqueuedAt: number): Promise<void> {
    for (;;) {
      const gate = this.gate(chatId)
      this.refill(gate)
      if (gate.minuteTokens >= 1 && gate.hourTokens >= 1) {
        gate.minuteTokens -= 1
        gate.hourTokens -= 1
        return
      }
      if (this.clock() - enqueuedAt > this.rate.queueTimeoutMs) {
        throw this.rateLimit(`chat ${chatId} rate limit: no token within ${this.rate.queueTimeoutMs} ms`)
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
  private refill(gate: ChatGate): void {
    const now = this.clock()
    const elapsed = Math.max(0, now - gate.refilledAt)
    gate.minuteTokens = Math.min(this.rate.perMinute, gate.minuteTokens + (elapsed / 60_000) * this.rate.perMinute)
    gate.hourTokens = Math.min(this.rate.perHour, gate.hourTokens + (elapsed / 3_600_000) * this.rate.perHour)
    gate.refilledAt = now
  }

  private gate(chatId: string): ChatGate {
    let gate = this.gates.get(chatId)
    if (!gate) {
      this.sweepIdleGates()
      gate = { chain: Promise.resolve(), queued: 0, minuteTokens: this.rate.perMinute, hourTokens: this.rate.perHour, refilledAt: this.clock() }
      this.gates.set(chatId, gate)
    }
    return gate
  }

  /**
   * Reclaim the idle gates: nothing queued and both buckets back at their caps
   * (after a refill). Runs on the caller's clock at every new-gate creation —
   * no timer; the walk costs O(live gates) per creation and amortizes to O(1)
   * per send. Reclamation equals a fresh gate (both buckets full), so dropping
   * one is unobservable to a later send of its chat.
   */
  private sweepIdleGates(): void {
    for (const [chatId, gate] of this.gates) {
      this.refill(gate)
      if (gate.queued === 0 && gate.minuteTokens >= this.rate.perMinute && gate.hourTokens >= this.rate.perHour) {
        this.gates.delete(chatId)
      }
    }
  }

  private rateLimit(message: string): PlatformError {
    return new PlatformError('rate-limit', `wecom: ${message}`, { published: 'no' })
  }
}
