/**
 * 微信适配器外壳（设计规格 5.3）：bot 身份（`weixin:<botId>`）、模式表、长轮询
 * 安装、出站发送门（串行队列与令牌桶）、运行态文件挂载与错误分类。`upload` 与
 * 内部媒体路由（三步上传、下载解密）随工单 M2 落地——本阶段出站上传以 `invalid`
 * 拒绝；typing 成员同样随工单 M2 接入，本阶段挂点为空实现。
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
import { noopTypingSeam, SendGate, sendPayload, type WeixinTypingSeam } from './send.ts'
import { WeixinState } from './state.ts'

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

  /** Input-status seam around a send; a no-op until work order M2 wires the real typing service (tests swap in a recorder). */
  typing: WeixinTypingSeam = noopTypingSeam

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
    this.modesTable = createWeixinModes()
    ctx.plugin(WeixinPollClient, this)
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
   * The three-step media upload (work order M2); this build stage refuses uploads.
   * @returns never; the refusal is an `invalid` platform error.
   */
  override async upload(_ref: ResourceRef, _scope: string, _ctx: PrepareContext): Promise<ResolvedResource> {
    throw new PlatformError('invalid', 'weixin: media upload is not part of this build stage', { published: 'no' })
  }

  /**
   * The outbound send path (`send.ts`): text payloads through the per-user
   * queue and token buckets; image / file payloads refuse until work order M2.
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
   * The internal `satori:` URL of one registered media resource (work order M2).
   * @param _msgid - the message id.
   * @param _index - the resource index.
   * @returns never in this build stage; the route is not defined yet.
   */
  mediaUrl(_msgid: string, _index: number): string {
    throw new PlatformError('invalid', 'weixin: internal media routes are not part of this build stage', { published: 'no' })
  }

  override async connect(): Promise<void> {
    if (this.pollClient === undefined) throw new Error('weixin: the poll client is not installed')
    await this.pollClient.start()
  }

  override async disconnect(): Promise<void> {
    await this.pollClient?.stop()
  }
}
