/**
 * `@yootun/dsh-im-router` — IM 消息路由插件。M0 为脚手架：插件身份、注入面与
 * 配置 schema 按 design spec 7.1 定形；路由行为（规则匹配、`next()` 透传、
 * 每聊天会话键、`oneshot`、composition 失效回复、Config 校验拒绝）随 M1 实现。
 * @module @yootun/dsh-im-router
 */
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'

/** Cordis function-plugin name. */
export const name = 'yootun-im-router'

/** Host services required before the router registers. */
export const inject = ['im']

/** How an unmatched message settles (design spec 7.1). */
export type RouterFallback = 'ignore' | 'default-dispatch'

/** Which chats a rule admits. */
export type RouterScope = 'p2p' | 'group' | 'both'

/** Whether a group chat needs the bot mentioned before the rule fires. */
export type RouterGroupPolicy = 'mention' | 'all'

/** How a routed message reaches the session agent. */
export type RouterDelivery = 'steer' | 'followup' | 'inject'

/** Whether one chat shares a conversation session or every message opens its own. */
export type RouterSessionKey = 'conversation' | 'oneshot'

/** One ordered routing rule: the first match routes, the rest see nothing. */
export interface RouterRule {
  /** Stable rule id; duplicate ids are rejected at config load (M1). */
  id: string
  /** Admission source ids this rule applies to; empty = any source. */
  sources: string[]
  /** Chat keys this rule applies to; empty = any chat. */
  chats: string[]
  /** Sender ids this rule applies to; empty = any sender. */
  users: string[]
  /** Chat kinds the rule admits. */
  scope: RouterScope
  /** Group admission policy. */
  groupPolicy: RouterGroupPolicy
  /** Composition of the hosted session the message is delivered into. */
  composition: { agentPreset: string; provider: string; model: string; cwd: string }
  /** Output renderer id of the session. */
  output: string
  /** Delivery mode into the session. */
  delivery: RouterDelivery
  /** Conversation session per chat, or a one-shot session per message. */
  sessionKey: RouterSessionKey
}

/** Router configuration (design spec 7.1). */
export interface Config {
  /** What an unmatched addressed message does: nothing, or the host's default dispatcher. */
  fallback: RouterFallback
  /** Ordered rules; first match routes. Product default ships no rules (nothing is admitted). */
  rules: RouterRule[]
}

export const Config = z.object({
  fallback: z.union(['ignore', 'default-dispatch'] as const).default('ignore').description('未命中消息的处置：忽略，或交给宿主默认 dispatcher。'),
  rules: z.array(z.object({
    id: z.string().required().description('规则 id，加载期查重。'),
    sources: z.array(z.string()).default([]).description('适用的准入来源 id；空 = 任意来源。'),
    chats: z.array(z.string()).default([]).description('适用的聊天键；空 = 任意聊天。'),
    users: z.array(z.string()).default([]).description('适用的发送者 id；空 = 任意发送者。'),
    scope: z.union(['p2p', 'group', 'both'] as const).default('both').description('接纳的聊天类型。'),
    groupPolicy: z.union(['mention', 'all'] as const).default('mention').description('群聊准入策略：@机器人 才触发，或全部触发。'),
    composition: z.object({
      agentPreset: z.string().required().description('托管会话的 agent preset。'),
      provider: z.string().required().description('模型提供方。'),
      model: z.string().required().description('模型 id。'),
      cwd: z.string().required().description('托管会话的绝对工作目录。'),
    }).description('托管会话组合。'),
    output: z.string().default('yootun-card').description('会话输出渲染器 id。'),
    delivery: z.union(['steer', 'followup', 'inject'] as const).default('steer').description('消息进入会话的方式。'),
    sessionKey: z.union(['conversation', 'oneshot'] as const).default('conversation').description('会话键：每聊天一个会话，或每消息一次性会话。'),
  })).default([]).description('有序路由规则；第一条命中即路由。'),
}).description('IM 消息路由设置')

/**
 * Register the `im/message` routing strategy. M0 scaffold: the routing
 * behaviour lands in M1 (design spec 7.1), so the plugin mounts with its
 * configuration and listens to nothing yet.
 * @param _ctx - host plugin context.
 * @param _config - loader-provided config.
 */
export function apply(_ctx: Context, _config: Config): void {
  // M1 wires the im/message listener here (常规顺序，位于 im-session-commands 之后).
}
