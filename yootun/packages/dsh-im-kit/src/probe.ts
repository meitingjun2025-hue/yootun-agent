/**
 * `ctx.im` 能力探测：不抛错的结构探测，业务插件据此降级（设计规格第 11 节——
 * 缺 `im` 插件不加载并 error，缺 `outputs` 渲染器禁用并 warn）。
 * @module @yootun/dsh-im-kit/src/probe
 */
import type { Context } from '@deepseek-ai/cordis'
import type { ImApi } from '@deepseek-ai/dsh-im'

/** The IM host abilities a yootun plugin may depend on, probed structurally. */
export interface ImCaps {
  /** The `im` service is mounted at all. */
  im: boolean
  /** `ctx.im.sessions` hosts records, bindings and durable deliveries. */
  sessions: boolean
  /** `ctx.im.outputs` accepts output renderer registrations. */
  outputs: boolean
  /** `ctx.im.stream` opens streamed publications. */
  stream: boolean
  /**
   * Button interactions come back as `im/button` events. The host re-emits them
   * from its outputs registry, so the probe answers the registry's presence;
   * whether one mounted bot actually renders buttons is the bot adapter's own
   * capability, checked per bot by the caller.
   */
  buttons: boolean
}

/**
 * Probe the IM host of this context without touching it.
 * @param ctx - the context whose `im` service is probed.
 * @returns the ability snapshot; every field `false` when no `im` service is mounted.
 */
export function probeIm(ctx: Context): ImCaps {
  return capsOf(ctx.get('im'))
}

/**
 * Read the abilities off one IM host reference.
 * @param im - the mounted IM service, or `undefined` when none is.
 * @returns the ability snapshot.
 */
export function capsOf(im: ImApi | undefined): ImCaps {
  if (im === undefined) return { im: false, sessions: false, outputs: false, stream: false, buttons: false }
  const outputs = typeof im.outputs?.register === 'function'
  return {
    im: true,
    sessions: typeof im.sessions?.ensure === 'function',
    outputs,
    stream: typeof im.stream === 'function',
    buttons: outputs,
  }
}
