/**
 * 企微适配器外壳（设计规格 5.3）：bot 身份（`wecom:<botId>`）、模式表与偏好
 * 顺序、长连接安装、出站命令通道与错误分类。M0 只接通连接生命周期与入站帧
 * 记录；upload / sendPayload / editPayload / deletePart / decodeEvent 的真实
 * 实现随 M2 落地，全部显式失败，不留静默空输出。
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
import { createWecomModes, type WecomModes } from './modes/index.ts'
import { WecomWsClient } from './ws.ts'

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

  /** Callback frames handed to {@link WecomBot.decodeEvent}, in arrival order (smoke-test observability). */
  readonly decodedFrames: WecomCallbackFrame[] = []

  private readonly modesTable: WecomModes = createWecomModes()

  constructor(ctx: Context, config: WecomConfig) {
    // 传输安全在加载期判定：明文 wsUrl 未显式放开时构造即失败，不进入连接重试循环（设计 10）。
    assertSecureWs(config)
    super(ctx, config, { id: `wecom:${config.botId}`, platform: 'wecom', adapter: 'wecom' })
    ctx.plugin(WecomWsClient, this)
  }

  /** The two modes; M2 builds them from the configuration (markdown dialect, template card). */
  override get modes(): WecomModes {
    return this.modesTable
  }

  /**
   * `markdown` first, `card` second: the card wins only when content carries buttons, via core's degradation score.
   */
  override readonly modeOrder: readonly ('markdown' | 'card')[] = ['markdown', 'card']

  override streamDriver(_mode: string, _target: Target): StreamDriver | undefined {
    // 流式回复只能被动（需要回调 req_id）：referrer 判定随 M2 的 stream.ts 落地。
    return undefined
  }

  /** Media assets belong to the bot (`media_id` is bot-scoped). */
  override resourceScope(_target: Target, _kind: ResourceKind): string {
    return this.config.botId
  }

  /** Whether a retried send is deduplicated by the platform: unproven, so no. */
  override idempotentSend(): boolean {
    return false
  }

  override async upload(_ref: ResourceRef, _scope: string, _ctx: PrepareContext): Promise<ResolvedResource> {
    throw new PlatformError('invalid', 'wecom: not implemented until M2')
  }

  override async sendPayload(_payload: unknown, _target: Target, _ctx: SendContext): Promise<SentPart> {
    throw new PlatformError('invalid', 'wecom: not implemented until M2')
  }

  override async editPayload(_part: SentPart, _payload: unknown, _handle: MessageHandle, _signal?: AbortSignal): Promise<void> {
    throw new PlatformError('invalid', 'wecom: not implemented until M2')
  }

  override async deletePart(_part: SentPart, _handle: MessageHandle): Promise<void> {
    throw new PlatformError('invalid', 'wecom: not implemented until M2')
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
   * Record one received callback frame and admit no session yet; the frame → `Session[]` decoder lands in M2
   * (design spec §5.5). Recording first keeps the smoke path observable.
   * @param frame - the received callback frame.
   * @returns the sessions of this frame, possibly empty.
   */
  async decodeEvent(frame: WecomCallbackFrame): Promise<Session[]> {
    this.decodedFrames.push(frame)
    return []
  }

  /**
   * Map a platform error onto the core taxonomy. M0 classifies everything unknown as `invalid` with the original
   * message; the full errcode table (846608 → `limit`, 45009 → `rate-limit`, …) lands in M2 (`errors.ts`).
   * @param error - whatever a platform call raised.
   * @returns the classified error.
   */
  override classify(error: unknown): PlatformError {
    if (error instanceof PlatformError) return error
    return new PlatformError('invalid', error instanceof Error ? error.message : String(error), { cause: error })
  }

  override async connect(): Promise<void> {
    if (this.adapter === undefined) throw new Error('wecom: the WebSocket client is not installed')
    await this.adapter.connect()
  }

  override async disconnect(): Promise<void> {
    await this.adapter?.disconnect()
  }
}
