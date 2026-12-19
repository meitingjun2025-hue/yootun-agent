/**
 * `@yootun/dsh-im-router` — IM 消息路由插件：以常规顺序（在 `im-session-commands`
 * 之后）监听 `im/message`，把消息投递进第一条命中规则指定的托管会话；未命中按
 * `fallback` 处置——`ignore` 短路为 `ignored`（宿主默认分派器与后置监听器都看不
 * 到），`default-dispatch` 才 `next()` 委托。会话键、composition 与投递方式都来
 * 自规则配置（设计规格 7.1）。会话创建之后同步登记可选的到达钩子，再询问可选的
 * 投递前钩子（其 await 不先于登记），`collect` 时以 `inject` 静默投递。
 * @module @yootun/dsh-im-router
 */
import type { Context } from '@deepseek-ai/cordis'
import { ImError, type ImMessage, type ImMessageEvent, type ImOutcome, type ImSessionRecord } from '@deepseek-ai/dsh-im'
import { setApprovalPolicy, type ApprovalPolicy, type ApprovalService } from '@deepseek-ai/dsh-user-approval'
import { defaultSanitizeErrorPresets, imKit } from '@yootun/dsh-im-kit'
import z from '@deepseek-ai/schemastery'

/** Cordis function-plugin name. */
export const name = 'yootun-im-router'

/** Host services required before the router registers. */
export const inject = ['im']

/** How an unmatched message settles (design spec 7.1). */
export type RouterFallback = 'ignore' | 'default-dispatch'

/** Copy language of the reply a failed routing produces. */
export type RouterLocale = 'zh' | 'en'

/** Which chats a rule admits. */
export type RouterScope = 'p2p' | 'group' | 'both'

/** Whether a group chat needs the bot mentioned before the rule fires. */
export type RouterGroupPolicy = 'mention' | 'all'

/** How a routed message reaches the session agent. */
export type RouterDelivery = 'steer' | 'followup' | 'inject'

/** Whether one chat shares a conversation session or every message opens its own. */
export type RouterSessionKey = 'conversation' | 'oneshot'

/** Composition of the hosted session a matched message is delivered into. */
export interface RouterComposition {
  /** Agent preset of the hosted session. */
  agentPreset: string
  /** Model provider route. */
  provider: string
  /** Model id on the provider route. */
  model: string
  /** Absolute working directory of the hosted session. */
  cwd: string
  /** Global tools the hosted session keeps visible; `deny` withdraws tools that have no answerer in a chat (e.g. `ask_user_question`). Set by rule providers; the static-rule schema does not take it (schemastery materializes an absent `allow` as `[]`, which withdraws every tool). */
  restrict?: { readonly allow?: readonly string[]; readonly deny?: readonly string[] }
}

/**
 * Rule-level approval policy: the value pinned onto the hosted sessions this rule creates, overriding the global
 * `approval` config. `'inherit'`（schema 缺省值）keeps the global config; `'ask'` / `'never'` pin their own value.
 * The default must stay `'inherit'` and not `'never'`: schemastery fills the configured default into every rule, so
 * only an explicit member distinguishes "not declared" from "pinned `never`".
 */
export type RouterRuleApproval = 'inherit' | 'ask' | 'never'

/** One ordered routing rule: the first match routes, the rest see nothing. */
export interface RouterRule {
  /** Stable rule id; duplicate ids are rejected at load. */
  id: string
  /**
   * Admission source ids this rule applies to; required non-empty. `'*'` as a member means every
   * admitted source — admission itself stays with the im host's `sources` rules, this only picks
   * the session a message is routed into.
   */
  sources: string[]
  /**
   * Bot ids this rule applies to — the `<scheme>:<principal>` id the mounted adapter registers
   * under; empty or absent = any bot. A bot matches by its full id or by its platform principal
   * (the segment after the last `:`), so an adapter replacement that renames the id scheme around
   * the same principal keeps matching without a rule change.
   */
  bots?: string[]
  /** Chat keys (`bot|chat.id`) this rule applies to; empty = any chat. */
  chats: string[]
  /** Sender ids this rule applies to; empty = any sender. */
  users: string[]
  /** Chat kinds the rule admits. */
  scope: RouterScope
  /** Group admission policy. */
  groupPolicy: RouterGroupPolicy
  /** Composition of the hosted session the message is delivered into. */
  composition: RouterComposition
  /** Output renderer id of the session. */
  output: string
  /** Approval policy pinned onto the sessions this rule creates; `'inherit'`（缺省）keeps the global config. */
  approval?: RouterRuleApproval
  /** Delivery mode into the session. */
  delivery: RouterDelivery
  /** Conversation session per chat, or a one-shot session per message. */
  sessionKey: RouterSessionKey
}

/** Router configuration (design spec 7.1). */
export interface Config {
  /** What an unmatched addressed message does: short-circuit as `ignored`, or the host's default dispatcher. */
  fallback: RouterFallback
  /** Copy language of the reply a failed routing produces. */
  locale: RouterLocale
  /** Agent presets whose failed routing replies carry one fixed line instead of the raw error. */
  sanitizeErrorPresets: readonly string[]
  /** Approval policy pinned onto every hosted session of the im host. */
  approval: ApprovalPolicy
  /** Ordered rules; first match routes. Product default ships no rules (nothing is admitted). */
  rules: RouterRule[]
}

/**
 * The rule provider service (`yootunImRules`, M3)：`@yootun/dsh-im-bots` 以
 * 注册表当前状态构造动态规则，路由在每条消息上先读它——提供者的规则排在
 * 静态 `rules` 之前，缺席（服务未挂载）时只看静态规则。
 */
export interface ImRuleProvider {
  /** The rules derived from the provider's current state, in provider order. */
  list(): RouterRule[]
}

/** Session facts and the verdict the router consumes from an intake policy. */
type IntakeSession = {
  sessionId: ImSessionRecord['sessionId']
  agentPreset: string
}

/** Choose silent collection or normal delivery for one ensured, not-yet-delivered message. */
type IntakeModeFor = (session: IntakeSession, message: ImMessage) => Promise<'collect' | 'deliver'>

/** Record one message after its inject delivery succeeded. */
type IntakeCollected = (sessionId: ImSessionRecord['sessionId'], message: ImMessage) => Promise<void>

/** The intake members router requires after `intakePolicyOf` proves both are mounted. */
interface IntakePolicy {
  /** Choose whether one ensured but not-yet-delivered message is collected silently or delivered normally. */
  intakeModeFor: IntakeModeFor
  /** Record one message after its inject delivery succeeded. */
  intakeCollected: IntakeCollected
}

/** Optional structural intake face of the preset policy, without depending on its plugin package. */
interface OptionalIntakePolicy {
  /**
   * Choose whether one ensured but not-yet-delivered message is collected silently or delivered normally.
   * @param session - the ensured session and its configured agent preset.
   * @param message - the admitted message.
   * @returns `collect` for inject-mode collection, or `deliver` for the rule's configured mode.
   */
  intakeModeFor?: IntakeModeFor
  /**
   * Record one message after its inject delivery succeeded.
   * @param sessionId - the session that admitted the message.
   * @param message - the delivered message.
   */
  intakeCollected?: IntakeCollected
  /**
   * 登记一条投递前的入站到达事实（可选钩子）：命中专用 preset 时返回登记句柄，
   * 投递成功补全、失败撤销；只撤销本次预占。非本 preset 或未启用编排返回
   * undefined，路由保持原行为。
   */
  intakeArrival?: (session: IntakeSession, message: ImMessage) => { complete(): void; revoke(): void } | undefined
}

/**
 * Read the optional intake policy through its minimal structural face. A service with either intake
 * member absent is treated as no policy, so routing returns to its pre-hook behavior.
 * @param ctx - host plugin context.
 * @returns the required intake members, or undefined when the service or either member is absent.
 */
function intakePolicyOf(ctx: Context): (IntakePolicy & { intakeArrival?: OptionalIntakePolicy['intakeArrival'] }) | undefined {
  const policy: OptionalIntakePolicy | undefined = ctx.get('yootunImPresetPolicy')
  return policy?.intakeModeFor !== undefined && policy.intakeCollected !== undefined
    ? {
      intakeModeFor: policy.intakeModeFor,
      intakeCollected: policy.intakeCollected,
      ...(policy.intakeArrival === undefined ? {} : { intakeArrival: policy.intakeArrival }),
    }
    : undefined
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Optional dynamic rule provider mounted by `@yootun/dsh-im-bots`. */
    yootunImRules?: ImRuleProvider
  }
}

export const Config = z.object({
  fallback: z.union(['ignore', 'default-dispatch'] as const).default('ignore').description('未命中消息的处置：忽略（短路为 ignored），或交给宿主默认 dispatcher。'),
  locale: z.union(['zh', 'en'] as const).default('zh').description('路由失败回复文案的语言。'),
  sanitizeErrorPresets: z.array(z.string()).default(defaultSanitizeErrorPresets()).description('这些 agent 预设的会话路由失败时只回固定提示句，不在聊天里出现原始错误文本（可能含内部标识或上游信息）；清单外的预设维持「前缀 + 原始错误」的既有回复。'),
  approval: z.union(['ask', 'never'] as const).default('never').description('托管会话的审批策略：never 在每次需审批的操作上确定性拒绝（IM 聊天里没有审批人，ask 会把轮次挂在占位卡直到 /stop 或进程重启）；ask 留给将来的审批卡桥接。'),
  rules: z.array(z.object({
    id: z.string().required().description('规则 id，加载期查重。'),
    sources: z.array(z.string()).required().description('适用的准入来源 id，`*` 表示任意已准入来源（准入本身仍由 im 宿主的 sources 规则把关）；加载期拒绝空清单。'),
    bots: z.array(z.string()).default([]).description('适用的 bot id（`<方案>:<主键>`，即挂载适配器注册的 id）；空 = 任意 bot。完整 id 或平台主键（末个冒号后的远端 id）一致即命中，替换适配器（同主键、不同 id 方案）零改动迁移。'),
    chats: z.array(z.string()).default([]).description('适用的聊天键（bot|chat.id）；空 = 任意聊天。'),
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
    approval: z.union(['inherit', 'ask', 'never'] as const).default('inherit').description('本规则创建的托管会话钉定的审批策略：inherit 沿用全局 approval 配置（缺省）；ask / never 覆盖全局值。缺省值必须是 inherit——schemastery 会把缺省填成具体值，路由要区分「未声明」与「显式 never」。'),
    delivery: z.union(['steer', 'followup', 'inject'] as const).default('steer').description('消息进入会话的方式。'),
    sessionKey: z.union(['conversation', 'oneshot'] as const).default('conversation').description('会话键：每聊天一个会话，或每消息一次性会话。'),
  })).default([]).description('有序路由规则；第一条命中即路由。'),
}).description('IM 消息路由设置')

/**
 * Reject rule sets the schema cannot express on its own: duplicate rule ids and rules with an empty
 * `sources` list. Called at plugin load, so a broken deployment fails loudly instead of silently
 * admitting nothing.
 * @param rules - the validated rules to check.
 * @throws when two rules share an id, or a rule names no admission source.
 */
export function assertRules(rules: readonly RouterRule[]): void {
  const seen = new Set<string>()
  for (const rule of rules) {
    if (rule.sources.length === 0) {
      throw new Error(`yootun-im-router: rule ${JSON.stringify(rule.id)} lists no admission source; a rule must name at least one source id.`)
    }
    if (seen.has(rule.id)) {
      throw new Error(`yootun-im-router: rule id ${JSON.stringify(rule.id)} is declared more than once; rule ids must be unique.`)
    }
    seen.add(rule.id)
  }
}

/**
 * The platform principal of one bot id: the segment after its last `:` (`<scheme>:<principal>` →
 * `<principal>`), or the whole id when it carries no `:`. Adapters may rename the id scheme around
 * an unchanged principal (the switch-drill's placeholder official adapter), so the `bots` filter
 * compares it alongside the full id.
 * @param bot - the bot id.
 * @returns the principal segment.
 */
function botPrincipal(bot: string): string {
  const at = bot.lastIndexOf(':')
  return at < 0 ? bot : bot.slice(at + 1)
}

/**
 * Whether one rule matches an admitted message: source, bot, chat key, sender, chat kind, and (in
 * groups under the `mention` policy) that the bot was addressed.
 * @param rule - the candidate rule.
 * @param event - the admitted message with its chat and admitting source.
 * @returns true when the rule owns this message.
 */
function matches(rule: RouterRule, event: ImMessageEvent): boolean {
  const { message } = event
  if (!rule.sources.includes('*') && !rule.sources.includes(event.source.id)) return false
  if (rule.bots !== undefined && rule.bots.length > 0) {
    const id = event.bot.id
    const principal = botPrincipal(id)
    const admitted = rule.bots.some(bot => bot === id || botPrincipal(bot) === principal)
    if (!admitted) return false
  }
  if (rule.chats.length > 0 && !rule.chats.includes(message.chat.key)) return false
  if (rule.users.length > 0 && !rule.users.includes(message.sender.id)) return false
  const ref = message.chat.ref
  const group = (ref.type === 'thread' ? ref.parent?.type : ref.type) !== 'direct'
  if (rule.scope === 'p2p' && group) return false
  if (rule.scope === 'group' && !group) return false
  if (group && rule.groupPolicy === 'mention' && !message.addressed) return false
  return true
}

/** Outcome reason recorded for an unmatched message under `fallback: 'ignore'` (design spec 7.1). */
const NO_MATCH_REASON = 'yootun-im-router: no rule matched'

/**
 * The readable prefix of the reply one failed routing produces on presets outside the sanitized
 * list, per locale; the failure reason follows it on the same line. This is the historical
 * non-video behavior and is kept as is.
 */
const FAILURE_PREFIX: Record<RouterLocale, string> = {
  zh: '消息未能进入会话：',
  en: 'The message could not enter the session: ',
}

/**
 * The fixed reply one failed routing produces for sanitized presets, per locale. The underlying
 * error can carry internal details (preset ids, provider messages, credentials), so sanitized
 * sessions get this line and presets outside the list keep the historical prefix-plus-error reply.
 */
const FAILURE_REPLY: Record<RouterLocale, string> = {
  zh: '消息暂时未能进入会话，请稍后重试。',
  en: 'The message could not enter the session right now. Please try again later.',
}

/**
 * The owner key of the session one message is routed into: the chat's conversation session, or a
 * one-shot session keyed by the message.
 * @param rule - the matched rule.
 * @param event - the admitted message.
 * @returns the `conversation:` / `oneshot:` session key.
 */
function sessionKeyOf(rule: RouterRule, event: ImMessageEvent): string {
  if (rule.sessionKey === 'oneshot') return `oneshot:${event.message.key}`
  return `conversation:${event.message.chat.key}`
}

/**
 * Route one message through its matched rule: ensure the hosted session, register the arrival with
 * the optional intake policy synchronously (before the awaited intake verdict yields the event loop),
 * deliver the message with an `<im-chat>` header, and answer with the handled outcome. A `collect`
 * verdict delivers silently with `inject` and records the message only after delivery succeeds; a
 * `deliver` verdict or no policy preserves the rule's configured mode. Verdict and delivery failures
 * revoke this one arrival reservation; hook failures take the existing routing-failure path because
 * the call is inside this function's `try`.
 * @param ctx - host plugin context.
 * @param config - the validated router configuration.
 * @param rule - the matched rule.
 * @param event - the admitted message.
 * @returns the handled outcome naming this router and the session.
 */
async function route(ctx: Context, config: Config, rule: RouterRule, event: ImMessageEvent): Promise<ImOutcome> {
  const { message } = event
  const chat = message.chat
  // 失败回复按会话预设区分：预设优先取已建立的会话记录，记录缺席（含
  // `ensureConversation` 自身失败）回落命中规则的组合预设，建会话失败同样脱敏。
  let record: ImSessionRecord | undefined
  try {
    record = await imKit.ensureConversation(ctx, {
      key: sessionKeyOf(rule, event),
      owner: 'yootun-im-router',
      composition: rule.composition,
      chat: chat.key,
      output: rule.output,
      ephemeral: rule.sessionKey === 'oneshot',
      meta: { ruleId: rule.id, yootunWritable: event.source.writable },
    })
    const intake = intakePolicyOf(ctx)
    // 到达登记在会话 ensure 之后同步完成，先于收集裁决的 await：该 await 会冲刷
    // 事件循环，让并发入站先登记而本消息丢失到达顺序。登记挂在与收集裁决同一份
    // 策略装配面上；裁决失败或投递失败只撤销本次预占，成功补全，不影响其他重投
    // 已成功的登记。钩子缺席（非本 preset 或未启用编排）保持原投递行为。
    const arrivalHandle = intake?.intakeArrival?.({ sessionId: record.sessionId, agentPreset: record.composition.agentPreset }, message)
    let verdict: 'collect' | 'deliver' | undefined
    try {
      verdict = intake === undefined
        ? undefined
        : await intake.intakeModeFor({ sessionId: record.sessionId, agentPreset: record.composition.agentPreset }, message)
      await event.deliver(record.sessionId, {
        mode: verdict === 'collect' ? 'inject' : rule.delivery,
        header: `<im-chat key="${chat.key}" source="${event.source.id}" type="${chat.ref.type}" user="${message.sender.id}" />`,
        // 消息自带的媒体随投递进入会话（下载与准入仍由 im 的 media 配置把关，
        // `satori:` 内部资源按接收 bot 的路由放行）。
        media: true,
      })
    } catch (deliveryError: unknown) {
      arrivalHandle?.revoke()
      throw deliveryError
    }
    arrivalHandle?.complete()
    if (intake !== undefined && verdict === 'collect') await intake.intakeCollected(record.sessionId, message)
    return { kind: 'handled', by: 'yootun-im-router', sessions: [record.sessionId] }
  } catch (error: unknown) {
    // The composition references something the host cannot resolve (an unknown preset, an offline
    // provider): answer the chat, then rethrow so the intake keeps the record pending instead of
    // settling a message nobody worked on. Sanitized presets get one fixed readable line — the
    // preset comes from the record when the session was created and falls back to the matched
    // rule's composition, so a failure inside `ensureConversation` itself stays sanitized too.
    // The raw error can embed provider text, ids or credentials: it never reaches sanitized
    // chats and the log line carries the error category only. Other presets keep the historical
    // prefix-plus-error reply; the rethrown error below is the durable record.
    const reason = error instanceof Error ? error.message : String(error)
    const preset = record?.composition.agentPreset ?? rule.composition.agentPreset
    const sanitized = config.sanitizeErrorPresets.includes(preset)
    ctx.logger.warn('yootun-im-router: routing failed for %s (%s)', message.key, error instanceof Error ? error.name : 'UnknownError')
    await event.reply(sanitized ? FAILURE_REPLY[config.locale] : `${FAILURE_PREFIX[config.locale]}${reason}`).catch((replyError: unknown) => {
      // The chat cannot hear the failure (platform refused the reply); the rethrown delivery error
      // below is the durable record of it.
      ctx.logger.warn('yootun-im-router: the routing-failure reply for %s was not delivered: %s',
        message.key, String(replyError))
    })
    throw error
  }
}

/**
 * The approval policy one hosted session pins: the rule that created it wins
 * over the global config when that rule explicitly pins a value. The rule is
 * looked up by the `meta.ruleId` the router wrote onto the session record,
 * within the same rule set the message routing reads (the provider's rules
 * first, the static rules after). A rule that is gone (a stale record of a
 * deleted rule), a missing `meta.ruleId`, and the `'inherit'` (or absent)
 * member all keep the global config value.
 * @param ctx - host plugin context.
 * @param config - the router configuration (global approval and static rules).
 * @param meta - the hosted session record's owner data.
 * @returns the effective approval policy.
 */
function effectiveApprovalOf(ctx: Context, config: Config, meta: Record<string, unknown> | undefined): ApprovalPolicy {
  const ruleId = meta?.ruleId
  if (typeof ruleId === 'string') {
    const provider = ctx.get('yootunImRules')
    const rules = provider === undefined ? config.rules : [...provider.list(), ...config.rules]
    const rule = rules.find(candidate => candidate.id === ruleId)
    if (rule?.approval !== undefined && rule.approval !== 'inherit') return rule.approval
  }
  return config.approval
}

/**
 * Register the `im/message` routing listener. A matched message is delivered into its rule's hosted
 * session. An unmatched message settles per `fallback`: `ignore` short-circuits as
 * `{ kind: 'ignored', reason: 'yootun-im-router: no rule matched' }` — neither the host's default
 * dispatcher (the innermost waterfall outcome) nor listeners registered after this router see it —
 * while `default-dispatch` delegates to them with `next()`.
 *
 * The candidate rules of one message are read per message: a mounted `yootunImRules` provider's
 * rules come first, the static `rules` follow, so a registry change reaches the next message
 * without a reload; with the provider absent only the static rules apply.
 *
 * Every hosted session of the im host is also pinned to an approval policy on
 * `agent/created` (create and resume alike): the creating rule's `approval`
 * member when it explicitly pins one (`ask` / `never`), the global `approval`
 * config otherwise. An IM chat has no approval answerer, so under
 * `ask` a tool call that needs approval parks its turn on the placeholder card until `/stop`
 * or restart, while `never` (the default) rejects such calls deterministically. The listener
 * runs after the official `permission-presets` initial pin — that one registers with
 * `{ prepend: true }` on the same event — so this override is the last `approval/policy`
 * event and therefore the effective one. The policy is pinned on create and resume
 * alike, so a session whose log still carries an earlier deployment's value regains the
 * current one once the rules change. Agents outside this host's hosted sessions and hosts
 * without an approval service are zero-action.
 * @param ctx - host plugin context.
 * @param config - loader-provided config.
 */
export function apply(ctx: Context, config: Config): void {
  assertRules(config.rules)
  ctx.on('im/resolve-chat', async (request, next) => {
    const { session, kind } = request
    const chat = await next()
    if (session.owner === 'yootun-im-router' && kind !== 'read' && session.meta?.yootunWritable === false) {
      throw new ImError('access', 'This chat is read-only.')
    }
    return chat
  })
  ctx.on('agent/created', ({ agent }): undefined => {
    // approval 经严格 `ctx.get` 读取（属性代理是拓扑敏感的；缺席——最小组合、
    // 测试装配没有审批缝——零动作）。
    const approval: ApprovalService | undefined = ctx.get('approval')
    if (approval === undefined) return
    const record = ctx.im.sessions.get(agent.id)
    if (record === undefined) return
    // 创建与恢复都钉：规则显式声明的策略优先，否则全局配置值；会话日志里陈旧
    // 的策略（如早期部署写入的 never）在 resume 时被覆盖，当前策略已等于生效
    // 值时不追加事件。
    const effective = effectiveApprovalOf(ctx, config, record.meta)
    if (approval.overrideOf(agent.session) === effective) return
    setApprovalPolicy(agent.session, effective)
    return undefined
  })
  imKit.onMessage(ctx, async (event, next) => {
    const provider = ctx.get('yootunImRules')
    const rules = provider === undefined ? config.rules : [...provider.list(), ...config.rules]
    const rule = rules.find(candidate => matches(candidate, event))
    if (rule === undefined) {
      if (config.fallback === 'ignore') return { kind: 'ignored', reason: NO_MATCH_REASON }
      return await next()
    }
    return await route(ctx, config, rule, event)
  })
}
