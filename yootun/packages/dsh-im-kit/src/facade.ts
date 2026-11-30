/**
 * `imKit` 门面：业务插件对 `ctx.im` 的薄转发层。每个方法先经 {@link probeIm}
 * 校验所需能力，缺失时抛 `ImCompatError`（code `YOOTUN_IM_CAP_MISSING`），调用
 * 方按码降级；转发本身不加工参数、不吞错（设计规格第 6 节）。
 * @module @yootun/dsh-im-kit/src/facade
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Fragment, MessageStream, StreamOptions } from '@deepseek-ai/cordis-plugin-im-core'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {
  ImApi, ImChatKey, ImDelivery, ImMessageEvent, ImOutcome, ImOutputRenderer, ImSendOptions, ImSendResult,
  ImSessionRecord, ImSessionSpec,
} from '@deepseek-ai/dsh-im'
import { ImCompatError } from './error.ts'
import { capsOf } from './probe.ts'

/** The facade methods every yootun IM business plugin consumes instead of `ctx.im` directly. */
export interface ImKit {
  /**
   * Create-or-refresh one hosted session by owner key, through `ctx.im.sessions.ensure`.
   * @param ctx - context hosting the IM service.
   * @param spec - the session spec (owner key, composition, bindings).
   * @returns the stored record with its session id and generation.
   */
  ensureConversation(ctx: Context, spec: ImSessionSpec): Promise<ImSessionRecord>
  /**
   * Record one durable delivery intent into a hosted session, through `ctx.im.sessions.deliver`.
   * @param ctx - context hosting the IM service.
   * @param target - session id or stable owner key.
   * @param delivery - the delivery (idempotency id, mode, content).
   */
  deliver(ctx: Context, target: SessionId | string, delivery: ImDelivery): Promise<void>
  /**
   * Publish one message into a chat, through `ctx.im.send`.
   * @param ctx - context hosting the IM service.
   * @param chat - the target chat key.
   * @param content - the message content.
   * @param options - quote/thread/referrer and receipt options.
   * @returns the publication outcome with its receipt status.
   */
  send(ctx: Context, chat: ImChatKey, content: Fragment, options?: ImSendOptions): Promise<ImSendResult>
  /**
   * Open a streamed publication into a chat, through `ctx.im.stream`.
   * @param ctx - context hosting the IM service.
   * @param chat - the target chat key.
   * @param options - stream and send options.
   * @returns the message stream whose `done` settles with the final result.
   */
  stream(ctx: Context, chat: ImChatKey, options?: ImSendOptions & StreamOptions): Promise<MessageStream>
  /**
   * Listen on the `im/message` waterfall, through `ctx.on`.
   * @param ctx - context hosting the IM service.
   * @param handler - the waterfall listener; call `next()` to delegate the decision.
   * @returns the listener disposer.
   */
  onMessage(ctx: Context, handler: (event: ImMessageEvent, next: () => Promise<ImOutcome>) => Promise<ImOutcome>): () => void
  /**
   * Register an output renderer, through `ctx.im.outputs.register` under an effect.
   * @param ctx - context hosting the IM service.
   * @param renderer - the renderer (id + per-turn `begin`).
   * @returns the effect disposer.
   */
  registerOutput(ctx: Context, renderer: ImOutputRenderer): () => void
}

/**
 * Resolve the IM service or fail on the missing capability. One `ctx.get` read per call: the facade is also called from
 * plugin bodies whose `inject` already declared `im`, so the topology-sensitive property proxy stays out of the library.
 * @param ctx - context hosting the IM service.
 * @param cap - capability the caller needs.
 * @returns the mounted IM host.
 */
function requireIm(ctx: Context, cap: 'im' | 'sessions' | 'outputs' | 'stream'): ImApi {
  const im: ImApi | undefined = ctx.get('im')
  if (im === undefined) {
    throw new ImCompatError('the IM host service (ctx.im) is not mounted; compose @deepseek-ai/dsh-im before this call')
  }
  if (!capsOf(im)[cap]) {
    throw new ImCompatError(`the mounted IM host lacks the ${cap} capability; upgrade @deepseek-ai/dsh-im or degrade`)
  }
  return im
}

/** The facade instance; methods are per-call (no state), so one shared object serves every plugin. */
export const imKit: ImKit = {
  ensureConversation: async (ctx, spec) => await requireIm(ctx, 'sessions').sessions.ensure(spec),
  deliver: async (ctx, target, delivery) => await requireIm(ctx, 'sessions').sessions.deliver(target, delivery),
  send: async (ctx, chat, content, options) => await requireIm(ctx, 'im').send(chat, content, options),
  stream: async (ctx, chat, options) => await requireIm(ctx, 'stream').stream(chat, options),
  onMessage: (ctx, handler) => {
    requireIm(ctx, 'im')
    return ctx.on('im/message', handler)
  },
  registerOutput: (ctx, renderer) => ctx.effect(
    () => requireIm(ctx, 'outputs').outputs.register(renderer),
    `yootun-im-kit: output renderer ${renderer.id}`,
  ),
}
