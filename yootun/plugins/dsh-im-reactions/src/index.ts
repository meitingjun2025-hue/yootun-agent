/**
 * `@yootun/dsh-im-reactions` — IM 工作表情回应插件：托管轮次在触发消息上用
 * 平台表情回应表达「处理中 / 已完成 / 出错」（轮次开始加 running 表情；轮次
 * 结束撤掉 running 并按终局加 done（成功）或 error（出错）；cancelled 只撤不
 * 加）。表情 key 按适配器的 `bot.platform` 从 `@yootun/dsh-im-kit` 的
 * `WORKING_REACTIONS` 查表——平台身份约定住门面库，本插件源码不含平台字面量。
 *
 * 能力探测：bot 未实现 `createReaction` / `deleteReaction`（如企微智能机器人
 * 没有表情 API）或平台不在表内 → 该轮次零动作；两者都要有，缺一会在轮次结
 * 束时留下撤不掉的 running 残留。所有表情调用 fire-and-forget：失败只记一条
 * 服务端 warn（同一轮次至多一条），绝不抛进事件发射方、绝不阻塞或改变轮次。
 * 权限：飞书需开通「添加 / 删除表情回复」（`im:message.reactions:write_only`）；
 * 未开通时 API 拒绝，按上述口径降级。
 * @module @yootun/dsh-im-reactions
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Bot, MessageRef } from '@deepseek-ai/cordis-plugin-im-core'
import type { ImActivity, ImActivityChange, ImMessage, ImMessageKey } from '@deepseek-ai/dsh-im'
import { messageIdOf, reactionsOf, type WorkingReactionSet } from '@yootun/dsh-im-kit'
import z from '@deepseek-ai/schemastery'

/** Cordis function-plugin name. */
export const name = 'yootun-im-reactions'

/** Host services required before the reactions plugin registers. */
export const inject = ['im']

/** Plugin configuration (design spec: working reactions). */
export interface Config {
  /** Whether working reactions are published at all; `false` subscribes no listener. */
  enabled: boolean
}

export const Config = z.object({
  enabled: z.boolean().default(true).description('是否发布工作表情回应；关闭时不订阅 im/activity。'),
}).description('IM 工作表情回应设置')

/**
 * The reaction call face the plugin needs of a bot: both methods must exist, because a
 * create-only adapter would strand the running emoji the turn start added.
 */
type ReactionBot = Bot & {
  createReaction(message: MessageRef, emoji: string): Promise<void>
  deleteReaction(message: MessageRef, emoji: string): Promise<void>
}

/**
 * Runtime capability probe narrowing a bot to {@link ReactionBot}.
 * @param bot - the bot serving the trigger's chat.
 * @returns true when the bot carries both reaction methods.
 */
function reacts(bot: Bot): bot is ReactionBot {
  return typeof bot.createReaction === 'function' && typeof bot.deleteReaction === 'function'
}

/** What one turn keeps while it runs: the resolved target, vocabulary, log state and its call chain. */
interface TurnReactions {
  /** Trigger message key, for the log line. */
  triggerKey: ImMessageKey
  /** The bot the start resolved (the same instance every call of this turn goes through). */
  bot: ReactionBot
  /** Reaction target: the platform message id plus the chat ref the trigger carried. */
  ref: MessageRef
  /** Emoji keys of the bot's platform. */
  set: WorkingReactionSet
  /** Whether the turn already logged one failed call (at most one warn per turn). */
  warned: boolean
  /** Serialized tail of the turn's reaction calls (each step runs after the previous settles). */
  chain: Promise<void>
}

/**
 * Resolve the reaction target and vocabulary for one trigger message, or `undefined` when
 * this platform cannot carry working reactions: the bot is unknown, lacks the two reaction
 * methods, or its platform has no entry in the emoji table. The bot table is read off the
 * satori service by name (`ctx.get('satori')?.bots`, keyed `platform:selfId` or bot id) —
 * the plugin declares `inject: ['im']` only, so the read does not widen its injection face.
 * @param ctx - host plugin context.
 * @param trigger - the message that triggered the turn.
 * @returns the resolved bot, target and emoji keys.
 */
function resolve(ctx: Context, trigger: ImMessage): { bot: ReactionBot; ref: MessageRef; set: WorkingReactionSet } | undefined {
  const bot = ctx.get('satori')?.bots[trigger.chat.bot]
  if (bot === undefined || !reacts(bot)) return undefined
  const set = reactionsOf(bot.platform)
  if (set === undefined) return undefined
  return { bot, ref: { id: messageIdOf(trigger.key), chat: trigger.chat.ref }, set }
}

/**
 * Append one step to a turn's serialized call chain. A failure is swallowed after one warn
 * for the turn: the reaction state of the message may lag behind the turn, but the turn
 * itself is never affected.
 * @param ctx - host plugin context.
 * @param entry - the turn's chain entry.
 * @param step - the reaction calls to run after everything the turn already issued.
 */
function enqueue(ctx: Context, entry: TurnReactions, step: () => Promise<void>): void {
  entry.chain = entry.chain.then(step).catch((error: unknown) => {
    if (!entry.warned) {
      entry.warned = true
      ctx.logger.warn('yootun-im-reactions: a working-reaction call on %s failed and was dropped (the turn itself is unaffected): %s',
        entry.triggerKey, error instanceof Error ? error.message : String(error))
    }
  })
}

/**
 * Turn start: resolve the trigger once and add the running emoji. The resolution (bot,
 * target, vocabulary) is what the end handler reuses, so an end that arrives while the
 * start's add is still in flight deletes exactly what this start added — in platform
 * order, never before it.
 * @param ctx - host plugin context.
 * @param turns - per-turn chain entries, keyed by trigger message key then turn number.
 * @param activity - the turn activity snapshot.
 */
function beginTurn(ctx: Context, turns: Map<ImMessageKey, Map<number, TurnReactions>>, activity: ImActivity): void {
  const trigger = activity.trigger
  if (trigger === undefined) return
  const resolved = resolve(ctx, trigger)
  if (resolved === undefined) return
  const entry: TurnReactions = {
    triggerKey: trigger.key,
    bot: resolved.bot,
    ref: resolved.ref,
    set: resolved.set,
    warned: false,
    chain: Promise.resolve(),
  }
  let byKey = turns.get(trigger.key)
  if (byKey === undefined) {
    byKey = new Map()
    turns.set(trigger.key, byKey)
  }
  byKey.set(activity.turn, entry)
  enqueue(ctx, entry, () => entry.bot.createReaction(entry.ref, entry.set.running))
}

/**
 * Turn end: remove the running emoji (an absent reaction deletes as a no-op), then mark
 * the settled state — done on success, error on failure, nothing on cancellation. The
 * chain entry is dropped once its last call settles.
 * @param ctx - host plugin context.
 * @param turns - per-turn chain entries, keyed by trigger message key then turn number.
 * @param activity - the turn activity snapshot.
 */
function endTurn(ctx: Context, turns: Map<ImMessageKey, Map<number, TurnReactions>>, activity: ImActivity): void {
  const trigger = activity.trigger
  if (trigger === undefined) return
  const entry = turns.get(trigger.key)?.get(activity.turn)
  if (entry === undefined) return
  enqueue(ctx, entry, async () => {
    await entry.bot.deleteReaction(entry.ref, entry.set.running)
    if (activity.status === 'done') await entry.bot.createReaction(entry.ref, entry.set.done)
    else if (activity.status === 'error') await entry.bot.createReaction(entry.ref, entry.set.error)
  })
  void entry.chain.then(() => {
    const byKey = turns.get(trigger.key)
    if (byKey === undefined) return
    byKey.delete(activity.turn)
    if (byKey.size === 0) turns.delete(trigger.key)
  })
}

/**
 * Subscribe the `im/activity` listener that publishes working reactions. Turn chains are
 * keyed by trigger message key and turn number, so a start and its end serialize even when
 * the turn settles within milliseconds of starting (the removal must never run ahead of
 * the add, or a running emoji would strand on the message). `enabled: false` subscribes
 * nothing; disposing the plugin fiber removes the listener and drops any pending chains.
 * @param ctx - host plugin context.
 * @param config - loader-provided config.
 */
export function apply(ctx: Context, config: Config): void {
  if (!config.enabled) return
  const turns = new Map<ImMessageKey, Map<number, TurnReactions>>()
  ctx.on('im/activity', (activity: ImActivity, change: ImActivityChange): void => {
    if (change === 'start') beginTurn(ctx, turns, activity)
    else if (change === 'end') endTurn(ctx, turns, activity)
  })
}
