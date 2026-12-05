/**
 * 微信适配器外壳（设计规格 5.3 的工单 M0 最小形态）：bot 身份（`weixin:<botId>`）、
 * 模式表、长轮询安装与错误分类。`upload` 与 `sendPayload` 的完整实现（媒体三步
 * 上传、按会话串行队列与令牌桶）随工单 M1 / M2 落地——本阶段出站调用以
 * `invalid` 拒绝；`getMessage` / `members` / typing 成员随工单 M2 落地。
 * @module @yootun/cordis-plugin-im-adapter-weixin/bot
 */
import type { Context } from '@deepseek-ai/cordis'
import {
  Adapter, PlatformError,
  type PrepareContext, type ResolvedResource, type ResourceKind, type ResourceRef, type SendContext, type SentPart,
  type Session, type Target,
} from '@deepseek-ai/cordis-plugin-im-core'
// Type-only: pulls the `ctx.http` request face the transport is built on.
import type {} from '@deepseek-ai/cordis-plugin-http'
import { WeixinApi } from './api.ts'
import { Config, type WeixinConfig } from './config.ts'
import { decodeEvent as decodeWeixinEvent } from './decode.ts'
import { classify } from './errors.ts'
import { createWeixinModes, type WeixinModes } from './modes/index.ts'
import { WeixinPollClient } from './poll.ts'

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

  private readonly modesTable: WeixinModes

  constructor(ctx: Context, config: WeixinConfig) {
    super(ctx, config, { id: `weixin:${config.botId}`, platform: 'weixin', adapter: 'weixin' })
    this.api = new WeixinApi((url, init) => ctx.http(url, init), config)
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

  /**
   * The three-step media upload (工单 M2); this build stage refuses uploads.
   * @returns never; the refusal is an `invalid` platform error.
   */
  override async upload(_ref: ResourceRef, _scope: string, _ctx: PrepareContext): Promise<ResolvedResource> {
    throw new PlatformError('invalid', 'weixin: media upload is not part of this build stage', { published: 'no' })
  }

  /**
   * The outbound send path (工单 M1：文本 payload、串行队列与令牌桶); this build
   * stage refuses sends.
   * @returns never; the refusal is an `invalid` platform error.
   */
  override async sendPayload(_payload: unknown, _target: Target, _ctx: SendContext): Promise<SentPart> {
    throw new PlatformError('invalid', 'weixin: outbound send is not part of this build stage', { published: 'no' })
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
   * Decode one received message into the sessions to publish (`decode.ts`).
   * @param message - one entry of a `getupdates` batch.
   * @param now - decode time override (tests inject a fixed clock).
   * @returns the sessions of this message, possibly empty.
   */
  async decodeEvent(message: Record<string, unknown>, now?: number): Promise<Session[]> {
    return await decodeWeixinEvent(this, message, now)
  }

  /**
   * The internal `satori:` URL of one registered media resource（工单 M2）。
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
