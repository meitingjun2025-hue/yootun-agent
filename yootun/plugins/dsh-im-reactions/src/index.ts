/**
 * `@yootun/dsh-im-reactions` — IM 轮次进度指示插件（表情回应与输入状态）：
 * 托管轮次开始时在触发消息上加「处理中」表情、有输入状态能力的 bot 同时开
 * 始输入状态；轮次结束撤掉 running 表情并按终局加「已完成」/「出错」表情
 * （cancelled 只撤不加）、停止输入状态。表情 key 按适配器的 `bot.platform`
 * 从 `@yootun/dsh-im-kit` 的 `WORKING_REACTIONS` 查表——平台身份约定住门面
 * 库，本插件源码不含平台字面量。
 *
 * 能力探测（两类独立）：bot 同时实现 `createReaction` / `deleteReaction` 且
 * 平台在表情表内才发表情（缺一会在轮次结束时留下撤不掉的 running 残留）；
 * bot 同时实现 `startTyping` / `stopTyping` 才发输入状态（缺一会留下停不下
 * 来的输入态）。企微两者皆无 → 该轮次零动作；飞书只有表情；微信只有输入状
 * 态。`typing: false` 关闭输入状态发布（表情不受影响）。
 *
 * 所有调用 fire-and-forget：同一轮次的表情与输入状态串在同一条 promise 链
 * 上，失败只记一条服务端 warn（同一轮次至多一条），绝不抛进事件发射方、绝
 * 不阻塞或改变轮次。表情权限：飞书需开通「添加 / 删除表情回复」
 * （`im:message.reactions:write_only`）；未开通时 API 拒绝，按上述口径降级。
 * @module @yootun/dsh-im-reactions
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Bot, ChatRef, MessageRef } from '@deepseek-ai/cordis-plugin-im-core'
import type { ImActivity, ImActivityChange, ImMessage, ImMessageKey } from '@deepseek-ai/dsh-im'
import { messageIdOf, reactionsOf, type WorkingReactionSet } from '@yootun/dsh-im-kit'
import z from '@deepseek-ai/schemastery'

/** Cordis function-plugin name. */
export const name = 'yootun-im-reactions'

/** Host services required before the reactions plugin registers. */
export const inject = ['im']

/** Plugin configuration (working reactions and the input-status face). */
export interface Config {
  /** Whether working reactions are published at all; `false` subscribes no listener. */
  enabled: boolean
  /** Whether the input status is published for bots carrying the capability; `false` leaves the reactions untouched. */
  typing: boolean
}

export const Config = z.object({
  enabled: z.boolean().default(true).description('是否发布轮次进度指示；关闭时不订阅 im/activity。'),
  typing: z.boolean().default(true).description('轮次进行中是否发布输入状态（bot 具备输入状态能力时；关闭不影响表情）。'),
}).description('IM 轮次进度指示设置（表情回应与输入状态）')

/**
 * The reaction call face the plugin needs of a bot: both methods must exist, because a
 * create-only adapter would strand the running emoji the turn start added.
 */
type ReactionBot = Bot & {
  createReaction(message: MessageRef, emoji: string): Promise<void>
  deleteReaction(message: MessageRef, emoji: string): Promise<void>
}

/**
 * The input-status call face the plugin needs of a bot: both methods must
 * exist, because a start-only adapter would leave an input status no `end`
 * ever stops.
 */
type TypingBot = Bot & {
  startTyping(target: { chat: ChatRef }): Promise<boolean>
  stopTyping(target: { chat: ChatRef }): Promise<void>
}

/**
 * Runtime capability probe narrowing a bot to {@link ReactionBot}.
 * @param bot - the bot serving the trigger's chat.
 * @returns true when the bot carries both reaction methods.
 */
function reacts(bot: Bot): bot is ReactionBot {
  return typeof bot.createReaction === 'function' && typeof bot.deleteReaction === 'function'
}

/**
 * Runtime capability probe narrowing a bot to {@link TypingBot}.
 * @param bot - the bot serving the trigger's chat.
 * @returns true when the bot carries both input-status methods.
 */
function types(bot: Bot): bot is TypingBot {
  return typeof (bot as Partial<TypingBot>).startTyping === 'function'
    && typeof (bot as Partial<TypingBot>).stopTyping === 'function'
}

/** What one turn keeps while it runs: the resolved call faces, log state and its call chain. */
interface TurnEntry {
  /** Trigger message key, for the log line. */
  triggerKey: ImMessageKey
  /** The reaction call face, when the bot and its platform carry the capability. */
  reactions?: {
    /** The bot the start resolved (the same instance every call of this turn goes through). */
    bot: ReactionBot
    /** Reaction target: the platform message id plus the chat ref the trigger carried. */
    ref: MessageRef
    /** Emoji keys of the bot's platform. */
    set: WorkingReactionSet
  }
  /** The input-status call face, when the bot carries the capability. */
  typing?: { bot: TypingBot }
  /** The chat ref the typing calls target. */
  chat: ChatRef
  /** Whether the turn already logged one failed call (at most one warn per turn). */
  warned: boolean
  /** Serialized tail of the turn's calls (each step runs after the previous settles). */
  chain: Promise<void>
}

/**
 * Resolve the call faces for one trigger message, or `undefined` when this bot
 * can carry neither face: the bot is unknown, lacks both method pairs, or its
 * platform has no entry in the emoji table. The bot table is read off the
 * satori service by name (`ctx.get('satori')?.bots`, keyed `platform:selfId` or
 * bot id) — the plugin declares `inject: ['im']` only, so the read does not
 * widen its injection face.
 * @param ctx - host plugin context.
 * @param trigger - the message that triggered the turn.
 * @returns the resolved faces.
 */
function resolve(ctx: Context, trigger: ImMessage): {
  reactions?: { bot: ReactionBot; ref: MessageRef; set: WorkingReactionSet }
  typing?: { bot: TypingBot }
} {
  const bot = ctx.get('satori')?.bots[trigger.chat.bot]
  if (bot === undefined) return {}
  const faces: {
    reactions?: { bot: ReactionBot; ref: MessageRef; set: WorkingReactionSet }
    typing?: { bot: TypingBot }
  } = {}
  if (reacts(bot)) {
    const set = reactionsOf(bot.platform)
    if (set !== undefined) {
      faces.reactions = { bot, ref: { id: messageIdOf(trigger.key), chat: trigger.chat.ref }, set }
    }
  }
  if (types(bot)) faces.typing = { bot }
  return faces
}

/**
 * Append one step to a turn's serialized call chain. A failure is swallowed after one warn
 * for the turn: the progress marks of the message may lag behind the turn, but the turn
 * itself is never affected.
 * @param ctx - host plugin context.
 * @param entry - the turn's chain entry.
 * @param step - the calls to run after everything the turn already issued.
 */
function enqueue(ctx: Context, entry: TurnEntry, step: () => Promise<void>): void {
  entry.chain = entry.chain.then(step).catch((error: unknown) => {
    if (!entry.warned) {
      entry.warned = true
      ctx.logger.warn('yootun-im-reactions: a progress-indicator call on %s failed and was dropped (the turn itself is unaffected): %s',
        entry.triggerKey, error instanceof Error ? error.message : String(error))
    }
  })
}

/**
 * Turn start: resolve the trigger once, then add the running emoji and start
 * the input status. The resolution (call faces, target, vocabulary) is what
 * the end handler reuses, so an end that arrives while the start's calls are
 * still in flight removes exactly what this start added — in platform order,
 * never before it.
 * @param ctx - host plugin context.
 * @param turns - per-turn chain entries, keyed by trigger message key then turn number.
 * @param activity - the turn activity snapshot.
 * @param config - loader-provided config (the typing switch).
 */
function beginTurn(ctx: Context, turns: Map<ImMessageKey, Map<number, TurnEntry>>, activity: ImActivity, config: Config): void {
  const trigger = activity.trigger
  if (trigger === undefined) return
  const resolved = resolve(ctx, trigger)
  if (resolved.reactions === undefined && resolved.typing === undefined) return
  const entry: TurnEntry = {
    triggerKey: trigger.key,
    ...(resolved.reactions !== undefined ? { reactions: resolved.reactions } : {}),
    ...(config.typing && resolved.typing !== undefined ? { typing: resolved.typing } : {}),
    chat: trigger.chat.ref,
    warned: false,
    chain: Promise.resolve(),
  }
  let byKey = turns.get(trigger.key)
  if (byKey === undefined) {
    byKey = new Map()
    turns.set(trigger.key, byKey)
  }
  byKey.set(activity.turn, entry)
  if (entry.reactions !== undefined) {
    const reactions = entry.reactions
    enqueue(ctx, entry, () => reactions.bot.createReaction(reactions.ref, reactions.set.running))
  }
  if (entry.typing !== undefined) {
    const typing = entry.typing
    enqueue(ctx, entry, async () => { await typing.bot.startTyping({ chat: entry.chat }) })
  }
}

/**
 * Turn end: remove the running emoji (an absent reaction deletes as a no-op),
 * then mark the settled state — done on success, error on failure, nothing on
 * cancellation — and stop the input status. The chain entry is dropped once
 * its last call settles.
 * @param ctx - host plugin context.
 * @param turns - per-turn chain entries, keyed by trigger message key then turn number.
 * @param activity - the turn activity snapshot.
 */
function endTurn(ctx: Context, turns: Map<ImMessageKey, Map<number, TurnEntry>>, activity: ImActivity): void {
  const trigger = activity.trigger
  if (trigger === undefined) return
  const entry = turns.get(trigger.key)?.get(activity.turn)
  if (entry === undefined) return
  enqueue(ctx, entry, async () => {
    if (entry.reactions !== undefined) {
      await entry.reactions.bot.deleteReaction(entry.reactions.ref, entry.reactions.set.running)
      if (activity.status === 'done') await entry.reactions.bot.createReaction(entry.reactions.ref, entry.reactions.set.done)
      else if (activity.status === 'error') await entry.reactions.bot.createReaction(entry.reactions.ref, entry.reactions.set.error)
    }
    if (entry.typing !== undefined) {
      await entry.typing.bot.stopTyping({ chat: entry.chat })
    }
  })
  void entry.chain.then(() => {
    const byKey = turns.get(trigger.key)
    if (byKey === undefined) return
    byKey.delete(activity.turn)
    if (byKey.size === 0) turns.delete(trigger.key)
  })
}

/**
 * Subscribe the `im/activity` listener that publishes the turn progress marks.
 * Turn chains are keyed by trigger message key and turn number, so a start and
 * its end serialize even when the turn settles within milliseconds of starting
 * (the removal must never run ahead of the add, or a running emoji would
 * strand on the message and an input status would never stop). `enabled:
 * false` subscribes nothing; disposing the plugin fiber removes the listener
 * and drops any pending chains.
 * @param ctx - host plugin context.
 * @param config - loader-provided config.
 */
export function apply(ctx: Context, config: Config): void {
  if (!config.enabled) return
  const turns = new Map<ImMessageKey, Map<number, TurnEntry>>()
  ctx.on('im/activity', (activity: ImActivity, change: ImActivityChange): void => {
    if (change === 'start') beginTurn(ctx, turns, activity, config)
    else if (change === 'end') endTurn(ctx, turns, activity)
  })
}
