/**
 * 企微适配器外壳（设计规格 5.3）：bot 身份（`wecom:<botId>`）、模式表与偏好
 * 顺序、长连接安装、`satori:` 媒体路由与入站媒体登记、出站命令通道与错误分
 * 类。所有平台操作都是对各自模块的一行委托——upload / sendPayload /
 * editPayload / deletePart 归 prepare.ts 与 send.ts，decodeEvent 归 decode.ts，
 * classify 归 errors.ts；流式驱动只在 `markdown` 且 `stream.enabled` 且
 * `target.referrer` 满足被动条件时给出（流式只能被动，core 对其余情况走缓冲
 * 终态策略）。平台没有读取命令与成员命令：`getMessage` 抛 `not-found`，
 * `members` 返回空页。
 * @module @yootun/cordis-plugin-im-adapter-wecom/bot
 */
import type { Context } from '@deepseek-ai/cordis'
import {
  Adapter, type ChatRef, type InboundMessage, type MembersPage, type MessageHandle, PlatformError,
  type PrepareContext, type ResolvedResource, type ResourceKind, type ResourceRef, type SendContext, type SentPart,
  type Session, type StreamDriver, type Target,
} from '@deepseek-ai/cordis-plugin-im-core'
import { WecomApi, type WecomCallbackFrame } from './api.ts'
import { assertSecureWs, Config, type WecomConfig } from './config.ts'
import { classify } from './errors.ts'
import { createWecomModes, type WecomModes } from './modes/index.ts'
import { mediaUrlOf, serveMediaResource, uploadResource, type WecomMediaAsset } from './prepare.ts'
import { deletePart as deleteSentPart, editPayload as editSentPayload, passiveReferrer, sendPayload as sendWecomPayload, SendGate, type WecomReferrer } from './send.ts'
import { createWecomStreamDriver } from './stream.ts'
import { decodeEvent as decodeWecomEvent } from './decode.ts'
import { WecomWsClient } from './ws.ts'

/** 内存登记表：`msgid → 媒体资源`（TTL 5 分钟，与下载 URL 有效期一致）。 */
class MediaRegistry {
  private readonly entries = new Map<string, WecomMediaAsset[]>()

  /** Register (or replace) the assets of one message. */
  register(msgid: string, assets: WecomMediaAsset[]): void {
    this.entries.set(msgid, assets)
  }

  /** The assets of one message, in registration order; unknown messages answer empty. */
  assetsOf(msgid: string): WecomMediaAsset[] {
    return this.entries.get(msgid) ?? []
  }

  /** Forget one message's registration (a pure-text callback re-decoding the same id). */
  forget(msgid: string): void {
    this.entries.delete(msgid)
  }
}

/**
 * WeCom (企业微信智能机器人) bot.
 *
 * One instance per configured bot. Bot id is `wecom:<botId>`, the reported platform is `wecom`, the adapter name is
 * `wecom`; `selfId` is the platform `botId` (the `aibotid` of every frame), known statically from the configuration.
 */
export class WecomBot extends Adapter<WecomConfig, WecomModes> {
  /** Required services: the Satori core plus the (possibly `im`-isolated) HTTP transport. */
  static override readonly inject = ['satori', 'http']

  /** Configuration schema, so a host can mount this class by reference (`WecomBot.Config`). */
  static readonly Config = Config

  /** Long-connection client; the constructor installs it, and it assigns itself here. */
  adapter?: WecomWsClient

  /** Outbound command channel: frame writes, `req_id` correlation, receipt timeouts. */
  readonly api = new WecomApi()

  /** Per-chat serial queue + token buckets every outbound send and stream frame goes through. */
  readonly sendGate: SendGate

  /** Inbound media registrations the `satori:` media route serves (5-minute TTL). */
  readonly media = new MediaRegistry()

  /** Callback frames handed to {@link WecomBot.decodeEvent}, in arrival order (smoke-test observability). */
  readonly decodedFrames: WecomCallbackFrame[] = []

  private readonly modesTable: WecomModes
  private streamDriverCache?: StreamDriver

  constructor(ctx: Context, config: WecomConfig) {
    // 传输安全在加载期判定：明文 wsUrl 未显式放开时构造即失败，不进入连接重试循环（设计 10）。
    assertSecureWs(config)
    super(ctx, config, { id: `wecom:${config.botId}`, platform: 'wecom', adapter: 'wecom' })
    this.sendGate = new SendGate(config.rate)
    ctx.plugin(WecomWsClient, this)
    // 入站媒体经内部路由交付：解码登记 `url`/`aeskey`，读取时下载密文并解密。
    this.defineInternalRoute('/messages/:msgid/resources/:index', async (request) => {
      const index = Number(request.params.index)
      if (!Number.isInteger(index) || index < 0) return new Response('wecom media index invalid', { status: 404 })
      return await serveMediaResource(this, request.params.msgid, index, request.signal)
    })
    this.modesTable = createWecomModes(config)
  }

  /** The two modes (`card` builds lazily inside {@link createWecomModes}). */
  override get modes(): WecomModes {
    return this.modesTable
  }

  /**
   * `markdown` first, `card` second: the card wins only when content carries buttons, via core's degradation score.
   */
  override readonly modeOrder: readonly ('markdown' | 'card')[] = ['markdown', 'card']

  /**
   * The stream driver: `markdown` with `stream.enabled` on, and only for a target whose referrer is a fresh message
   * callback (a stream is a passive reply; everything else buffers to the core `final` strategy).
   */
  override streamDriver(mode: string, target: Target): StreamDriver | undefined {
    if (mode !== 'markdown' || !this.config.stream.enabled) return undefined
    if (!passiveReferrer(target.referrer, this.config.reply.windowMs, this.now())) return undefined
    return (this.streamDriverCache ??= createWecomStreamDriver(this))
  }

  /** Media assets belong to the bot (`media_id` is bot-scoped). */
  override resourceScope(_target: Target, _kind: ResourceKind): string {
    return this.config.botId
  }

  /** Whether a retried send is deduplicated by the platform: unproven, so no. */
  override idempotentSend(): boolean {
    return false
  }

  /** Three-step chunked upload (`prepare.ts`), keyed `media_id` valid for 3 days. */
  override async upload(ref: ResourceRef, scope: string, ctx: PrepareContext): Promise<ResolvedResource> {
    return await uploadResource(this, ref, scope, ctx)
  }

  /** Passive within the reply window, active otherwise; serialized and rate-bucketed per chat (`send.ts`). */
  override async sendPayload(payload: unknown, target: Target, ctx: SendContext): Promise<SentPart> {
    return await sendWecomPayload(this, payload, target, ctx)
  }

  /** Streamed frames and 5-second card updates only; every other kind is refused (`send.ts`). */
  override async editPayload(part: SentPart, payload: unknown, handle: MessageHandle, signal?: AbortSignal): Promise<void> {
    await editSentPayload(this, part, payload, handle, signal)
  }

  /** Streams finish in place with a continuation hint; the platform has no delete command (`send.ts`). */
  override async deletePart(part: SentPart, handle: MessageHandle): Promise<void> {
    await deleteSentPart(this, part, handle)
  }

  /** The platform has no message-read command, so a read can only miss. */
  override async getMessage(_chat: ChatRef, id: string): Promise<InboundMessage> {
    throw new PlatformError('not-found', `wecom: the platform has no read command (message ${id})`, { published: 'no' })
  }

  /** The platform has no member command; the roster answers empty. */
  override async members(_chat: ChatRef, _cursor?: string, _limit?: number): Promise<MembersPage> {
    return { data: [] }
  }

  /**
   * Record one received callback frame and decode it into sessions (`decode.ts`). Recording first keeps the smoke
   * path observable; the media route reads the registrations the decoder wrote.
   * @param frame - the received callback frame.
   * @param now - decode time override (tests inject a fixed clock).
   * @returns the sessions of this frame, possibly empty.
   */
  async decodeEvent(frame: WecomCallbackFrame, now?: number): Promise<Session[]> {
    this.decodedFrames.push(frame)
    return await decodeWecomEvent(this, frame, now)
  }

  /** The internal `satori:` URL of one registered media resource. */
  mediaUrl(msgid: string, index: number): string {
    return mediaUrlOf(this, msgid, index)
  }

  /**
   * Map a platform error onto the core taxonomy (`errors.ts`): receipts keep
   * the platform's own sentence, transport failures are retryable.
   * @param error - whatever a platform call raised.
   * @returns the classified error.
   */
  override classify(error: unknown): PlatformError {
    return classify(error)
  }

  /** The referrer a session carries, narrowed for tests and the composition assertions. */
  referrerOf(target: Target): WecomReferrer | undefined {
    return passiveReferrer(target.referrer, this.config.reply.windowMs, this.now())
  }

  override async connect(): Promise<void> {
    if (this.adapter === undefined) throw new Error('wecom: the WebSocket client is not installed')
    await this.adapter.connect()
  }

  override async disconnect(): Promise<void> {
    await this.adapter?.disconnect()
  }
}
