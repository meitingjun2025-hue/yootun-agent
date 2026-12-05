/**
 * 微信适配器外壳（设计规格 5.3）：bot 身份（`weixin:<botId>`）、模式表、长轮
 * 询安装、`satori:` 媒体路由与入站媒体登记、出站发送门（串行队列与令牌桶）、
 * 三步上传、输入状态服务、运行态文件挂载与错误分类。平台操作是对各自模块的
 * 一行委托——upload / sendPayload 归 prepare.ts 与 send.ts，decodeEvent 归
 * decode.ts，classify 归 errors.ts，输入状态归 typing.ts。平台没有编辑与撤
 * 回命令：`editPayload` / `deletePart` 不声明，core 按不支持处理。
 * @module @yootun/cordis-plugin-im-adapter-weixin/bot
 */
import type { Context } from '@deepseek-ai/cordis'
import {
  Adapter, PlatformError,
  type ChatRef, type MembersPage, type PrepareContext, type ResolvedResource, type ResourceKind, type ResourceRef,
  type SendContext, type SentPart, type Session, type StreamDriver, type Target,
} from '@deepseek-ai/cordis-plugin-im-core'
// Type-only: pulls the `ctx.http` request face the transport is built on.
import type {} from '@deepseek-ai/cordis-plugin-http'
import { WeixinApi } from './api.ts'
import { Config, type WeixinConfig } from './config.ts'
import { decodeEvent as decodeWeixinEvent } from './decode.ts'
import { classify } from './errors.ts'
import { createWeixinModes, type WeixinModes } from './modes/index.ts'
import { WeixinPollClient } from './poll.ts'
import { mediaUrlOf, serveMediaRoute, uploadResource, type WeixinMediaAsset } from './prepare.ts'
import { SendGate, sendPayload, type WeixinTypingSeam } from './send.ts'
import { WeixinState } from './state.ts'
import { WeixinTyping } from './typing.ts'

/**
 * The inbound media registry (design spec §5.9): the decoder registers each
 * message's assets keyed by their item order; the internal route serves them
 * until the TTL passes. Registrations are memory only — the runtime file
 * never carries download parameters (design spec §5.5).
 */
class MediaRegistry {
  private readonly entries = new Map<string, WeixinMediaAsset[]>()
  /** The epoch ms of the last expired-entry sweep. */
  private lastSweepAt = 0
  /**
   * The registration moment the current sweep judges against. Sweeping and
   * expiry share one clock: the caller's decode time (`decodeEvent`'s
   * injectable `now`, `Date.now()` in production) is the same value
   * `expiresAt` was computed from, so a sweep can never mistake a live
   * registration for an expired one because the two clocks disagree.
   */
  private lastRegisterAt = 0
  /** The registration TTL this registry sweeps by (the adapter's `media.inboundTtlMs`). */
  private readonly ttlMs: number

  constructor(ttlMs: number) {
    this.ttlMs = ttlMs
  }

  /**
   * Put one asset at its item index (or replace it on a replayed decode) and
   * amortize an expiry sweep. `registeredAt` is the decode time the asset's
   * `expiresAt` was derived from — the sweep judges expiry against it, so
   * caller and registry cannot disagree about what "now" means.
   */
  register(msgid: string, index: number, asset: WeixinMediaAsset, registeredAt: number = Date.now()): void {
    this.lastRegisterAt = registeredAt
    const assets = this.entries.get(msgid) ?? []
    assets[index] = asset
    this.entries.set(msgid, assets)
    this.sweepExpired()
  }

  /** The assets of one message, in registration order; unknown messages answer empty. */
  assetsOf(msgid: string): (WeixinMediaAsset | undefined)[] {
    return this.entries.get(msgid) ?? []
  }

  /** Forget one message's registration (a re-decode of the same id starts clean). */
  forget(msgid: string): void {
    this.entries.delete(msgid)
  }

  /**
   * Amortized sweep of fully expired registrations (design spec §5.9): runs at
   * every registration, but no more often than one TTL has passed since the
   * previous sweep (or whenever the table grew past 256 messages). Expiry is
   * judged on the latest registration moment (`lastRegisterAt`) — the same
   * clock `expiresAt` was computed from — never on a second wall clock.
   * Reading is unaffected — `serveMediaResource` answers 404 for an expired
   * asset either way, so a sweep only releases memory earlier.
   */
  private sweepExpired(): void {
    const now = this.lastRegisterAt
    if (this.entries.size < 256 && now - this.lastSweepAt < this.ttlMs) return
    this.lastSweepAt = now
    for (const [msgid, assets] of this.entries) {
      if (assets.every(asset => asset === undefined || asset.expiresAt <= now)) this.entries.delete(msgid)
    }
  }
}

/**
 * WeChat ClawBot adapter.

 * One instance per configured bot. Bot id is `weixin:<botId>`, the reported platform is `weixin`, the adapter name is
 * `weixin`; `selfId` is the platform `ilink_bot_id`, known statically from the configuration.
 */
export class WeixinBot extends Adapter<WeixinConfig, WeixinModes> {
  /** Required services: the Satori core plus the (possibly `im`-isolated) HTTP transport. */
  static override readonly inject = ['satori', 'http']

  /** Configuration schema, so a host can mount this class by reference (`WeixinBot.Config`). */
  static readonly Config = Config

  /** Long-poll client; the constructor installs it, and it assigns itself here. */
  pollClient?: WeixinPollClient

  /** Outbound request channel: endpoint methods over the injected transport. */
  readonly api: WeixinApi

  /** Per-user serial queue and token buckets of the outbound sends. */
  readonly sendGate: SendGate

  /** Input-status seam around a send; the real typing service mounts in the constructor (tests swap in a recorder). */
  typing: WeixinTypingSeam

  /** Inbound media registrations the `satori:` media route serves (TTL `media.inboundTtlMs`). */
  readonly media = new MediaRegistry(this.config.media.inboundTtlMs)

  /** The input-status service (`typing.ts`): tickets, keepalive, back-off. */
  readonly typingService: WeixinTyping

  /** Senders dropped by the admission gate (test observability; design spec §3). */
  ignoredSenders = 0

  private stateInstance: WeixinState | undefined
  /** The in-flight load of {@linkcode ensureState}; concurrent callers share it. */
  private statePromise: Promise<WeixinState> | undefined

  private readonly modesTable: WeixinModes

  constructor(ctx: Context, config: WeixinConfig) {
    super(ctx, config, { id: `weixin:${config.botId}`, platform: 'weixin', adapter: 'weixin' })
    this.api = new WeixinApi((url, init) => ctx.http(url, init), {
      baseUrl: config.baseUrl,
      token: config.token,
      botAgent: config.botAgent,
      pollTimeoutMs: config.poll.requestTimeoutMs,
      sendTimeoutMs: config.send.requestTimeoutMs,
      networkRetryDelaysMs: config.send.networkRetryDelaysMs,
    })
    this.sendGate = new SendGate(config.send.rate)
    this.typingService = new WeixinTyping({
      api: this.api,
      config: config.typing,
      logger: ctx.logger,
      contextTokenFor: userId => this.stateInstance?.contextTokenFor(userId),
    })
    // 发送路径经 seam 暂停与恢复输入状态：接口与真实服务一致。
    this.typing = this.typingService
    this.modesTable = createWeixinModes()
    ctx.plugin(WeixinPollClient, this)
    // 入站媒体经内部路由交付：解码登记下载地址与密钥，读取时下载密文并解密。
    this.defineInternalRoute('/messages/:msgid/resources/:index', async (request) => {
      return await serveMediaRoute(this, request.params.msgid, request.params.index, request.signal)
    })
  }

  /** The single `text` mode. */
  override get modes(): WeixinModes {
    return this.modesTable
  }

  /** Only the text mode exists; core resolves it for every publication. */
  override readonly modeOrder: readonly 'text'[] = ['text']

  /** Media resources belong to the bot (download parameters are bot-scoped). */
  override resourceScope(_target: Target, _kind: ResourceKind): string {
    return this.config.botId
  }

  /** Whether a retried send is deduplicated by the platform: unproven, so no. */
  override idempotentSend(): boolean {
    return false
  }

  /** No stream driver: core uses the built-in `final` strategy, one message per settled turn. */
  override streamDriver(_mode: string, _target: Target): StreamDriver | undefined {
    return undefined
  }

  /**
   * The three-step media upload (`prepare.ts`): size and type checks, the
   * upload address, the chunked encrypted CDN POST, the media object the send
   * step embeds.
   */
  override async upload(ref: ResourceRef, scope: string, ctx: PrepareContext): Promise<ResolvedResource> {
    return await uploadResource(this, ref, scope, ctx)
  }

  /**
   * The outbound send path (`send.ts`): text payloads through the per-user
   * queue and token buckets; a media payload goes out once and never retries.
   * @param payload - the mode's payload.
   * @param target - target chat with its optional referrer.
   * @param ctx - part index and options.
   * @returns the published part.
   */
  override async sendPayload(payload: unknown, target: Target, ctx: SendContext): Promise<SentPart> {
    return await sendPayload(this, payload, target, ctx)
  }

  /**
   * Map a platform error onto the core taxonomy (`errors.ts`).
   * @param error - whatever a platform call raised.
   * @returns the classified error.
   */
  override classify(error: unknown): PlatformError {
    return classify(error)
  }

  /**
   * The platform has no read-one-message command.
   * @returns never; the refusal is a `not-found` platform error.
   */
  override async getMessage(_chat: ChatRef, _id: string): Promise<never> {
    throw new PlatformError('not-found', 'weixin: the platform has no read-one-message command', { published: 'no' })
  }

  /**
   * The platform has no member command.
   * @returns an empty page.
   */
  override async members(_chat: ChatRef, _cursor?: string, _limit?: number): Promise<MembersPage> {
    return { data: [] }
  }

  /**
   * Decode one received message into the sessions to publish (`decode.ts`).
   * @param message - one entry of a `getupdates` batch.
   * @param now - decode time override (tests inject a fixed clock).
   * @returns the sessions of this message, possibly empty.
   */
  async decodeEvent(message: Record<string, unknown>, now?: number): Promise<Session[]> {
    return await decodeWeixinEvent(this, message, now)
  }

  /** The runtime state file of this bot; `undefined` before the first connect loaded it. */
  get state(): WeixinState | undefined {
    return this.stateInstance
  }

  /**
   * Load the runtime state file once per bot (idempotent); failures to read or
   * create it never throw — the adapter runs without persistence.
   * @returns the state instance.
   */
  async ensureState(): Promise<WeixinState> {
    // 缓存进行中的加载：并发调用共享同一 promise，不会各建一个实例互相覆盖
    // （open 不抛错，promise 不会拒绝）。
    this.statePromise ??= WeixinState.open({
      botId: this.config.botId,
      token: this.config.token,
      dir: this.config.state.dir,
      seenLimit: this.config.state.seenLimit,
      contextLimit: this.config.state.contextLimit,
      logger: this.ctx.logger,
    }).then(state => {
      this.stateInstance = state
      return state
    })
    return await this.statePromise
  }

  /**
   * The internal `satori:` URL of one registered media resource.
   * @param msgid - the message id the registration is keyed by.
   * @param index - the resource index within the message.
   * @returns the internal URL the internal route serves.
   */
  mediaUrl(msgid: string, index: number): string {
    return mediaUrlOf(this, msgid, index)
  }

  /**
   * Start the input-status indicator of one chat (design spec §5.8): direct
   * chats only — the caller (`dsh-im-reactions`) passes the trigger's chat
   * ref and knows nothing of the adapter's prefixes. Reuses a running
   * indicator; failures answer `false` and never throw.
   * @param target - the chat to indicate typing in.
   * @returns whether the indicator is now (or already) running.
   */
  async startTyping(target: { chat: ChatRef }): Promise<boolean> {
    const userId = typingUserIdOf(target.chat)
    if (userId === undefined) return false
    return await this.typingService.startTyping(userId)
  }

  /**
   * Stop the input-status indicator of one chat (design spec §5.8). Idempotent;
   * a refused stop frame is a warning only.
   * @param target - the chat to stop the indicator in.
   */
  async stopTyping(target: { chat: ChatRef }): Promise<void> {
    const userId = typingUserIdOf(target.chat)
    if (userId === undefined) return
    await this.typingService.stopTyping(userId)
  }

  /**
   * Whether one user's indicator is currently running (test observability).
   * @param userId - the platform `ilink_user_id`.
   * @returns whether the indicator is running.
   */
  typingActive(userId: string): boolean {
    return this.typingService.typingActive(userId)
  }

  override async connect(): Promise<void> {
    if (this.pollClient === undefined) throw new Error('weixin: the poll client is not installed')
    await this.pollClient.start()
  }

  override async disconnect(): Promise<void> {
    await this.pollClient?.stop()
    // 断开时停止所有进行中的输入状态并清定时器（设计规格 5.8）。
    await this.typingService.stopAll()
  }
}

/**
 * The platform user id of a typing target: direct chats with the `user:`
 * prefix only (design spec §5.8 — the caller is platform-neutral).
 * @param chat - the chat ref.
 * @returns the user id, or `undefined` for anything else.
 */
function typingUserIdOf(chat: ChatRef): string | undefined {
  if (chat.type !== 'direct' || !chat.id.startsWith('user:')) return undefined
  return chat.id.slice('user:'.length)
}
