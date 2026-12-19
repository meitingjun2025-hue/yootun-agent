/**
 * `@yootun/dsh-im-approval` — IM 审批卡桥接：托管会话的需审批工具调用在会话的
 * 可写主绑定聊天里出一张「批准 / 拒绝」卡片，点按钮即决定，工具继续或失败。
 *
 * 应答面以 `{ prepend: true, global: true }` 注册 `approval/request` 瀑布监听：官方
 * 宿主的应答者（typert 网关、session-controller、ACP 桥）把请求挂给各自的客户端，
 * IM 托管 agent 没有这样的客户端，不抢在它们前面就会永久挂起。该事件以
 * `scopeTarget(agent, agent)` 派发，filter 会整体滤掉根级监听器，`global` 是收到
 * 请求的前提；放行面仍由 `decide` 的托管会话判定约束。非托管会话一律 `next()`
 * 委托，官方面行为不变。
 *
 * 配合：审批请求只在路由 `approval: 'ask'` 下派发（`never` 在派发前短路，本插
 * 件收不到）；产品 patch 给 `yootun-im-router` 行覆盖 `approval: ask`。桥接挂
 * 载 ⇒ 路由 ask；桥接缺席 ⇒ 路由改回 never，否则需审批操作回到挂起。
 *
 * 收场语义：点击按按钮 id 认领（uuid 命中待决表才处理，重复点击与陌生 id 忽
 * 略）；`approvers: 'sender'` 只认触发消息的发送者（会话当前轮次的 trigger，
 * 回退到主绑定聊天最近一条记录；都取不到时退化为聊天内任何人并记一条 warn），
 * `'chat'` 接受准入聊天内任何用户（官方 `users` 白名单已兜底）。超时按
 * `'rejected'`，`req.signal` 中止按 `'cancelled'`，插件卸载把在途请求按
 * `'cancelled'` 收场；同一请求只收场一次。收场先 `resolve` 放行工具，再查操
 * 作人姓名改卡——姓名只是展示，查不到或失败回退平台 id 并记一条 info，绝不影
 * 响已落地的收场。
 *
 * 展示面：卡片带标题条（请求卡警示橙，收场卡按终局绿 / 红 / 默认）；工具以
 * 描述首句（中文摘要）作展示名，无合适首句回退去服务器前缀的短名；操作人显示
 * 名册里的姓名，平台点击事件不带姓名（飞书 `card.action.trigger` 只给 id）时
 * 经 `ctx.im.members` 按聊天查名册。
 *
 * 失败面：会话没有可写主绑定、发卡打开失败都按 `'unavailable'` 收场
 * （fail-closed）；平台调用 fire-and-forget，失败记 warn，绝不把异常抛进审批
 * 服务（抛出会被官方归一为 `'unavailable'`，收容必须发生在返回之前）。卡片
 * 外部文本（工具名、原因）全部是纯 `text` 元素，标题条只携带固定的主题与文案，
 * 外部文本不改变卡片结构。
 * @module @yootun/dsh-im-approval
 */
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { h, type Element, type MessageStream, type Theme, type UserRef } from '@deepseek-ai/cordis-plugin-im-core'
import type { ImButtonEvent, ImChatKey, ImSessionRecord } from '@deepseek-ai/dsh-im'
import type { ApprovalOutcome, ApprovalRequestEvent } from '@deepseek-ai/dsh-user-approval/types'
import { imKit } from '@yootun/dsh-im-kit'
import z from '@deepseek-ai/schemastery'

/** Cordis function-plugin name. */
export const name = 'yootun-im-approval'

/** Host services required before the bridge registers. */
export const inject = ['im']

/** Who may settle an approval card by clicking. */
export type Approvers = 'sender' | 'chat'

/** Card copy language of the approval card. */
export type Locale = 'zh' | 'en'

/** Plugin configuration. */
export interface Config {
  /** Whether approval cards are bridged at all; `false` registers no listener (route `approval` should go back to `never`). */
  enabled: boolean
  /** Who may click: the turn's triggering sender only, or any user of the admitted chat. */
  approvers: Approvers
  /** How long a card waits for a click; a timed-out request settles `'rejected'`. */
  timeoutMs: number
  /** Card copy language. */
  locale: Locale
}

export const Config = z.object({
  enabled: z.boolean().default(true).description('是否桥接审批卡；关闭时不注册任何监听（路由 approval 应改回 never，否则需审批操作挂起）。'),
  approvers: z.union(['sender', 'chat'] as const).default('sender').description('谁可以点按钮：sender 只有触发消息的发送者（取不到发送者时退化为聊天内任何人并记 warn），chat 是准入聊天内任何用户（官方 users 白名单已兜底）。'),
  timeoutMs: z.natural().min(10000).role('ms').default(300000).description('等待点击的时长；超时按拒绝收场。'),
  locale: z.union(['zh', 'en'] as const).default('zh').description('审批卡文案语言。'),
}).description('IM 审批卡桥接设置')

/** Card copy of one locale; every new key must be added to both entries (a zh/en key-set test enforces it). */
export interface Copy {
  /** Title-bar line of a pending card. */
  title: string
  /** Label preceding the tool display name on a pending card. */
  toolLabel: string
  /** Label preceding the asker's reason. */
  reasonLabel: string
  /** Hint line stating the click deadline and the timeout outcome. */
  timeoutHint: (seconds: number) => string
  /** Label of the approving button. */
  approve: string
  /** Label of the rejecting button. */
  reject: string
  /** Verdict line after a click on the approving button. */
  approved: string
  /** Verdict line after a click on the rejecting button. */
  rejected: string
  /** Verdict line after the asker withdrew the request (`req.signal` abort, plugin unload). */
  cancelled: string
  /** Verdict line after the deadline passed. */
  timedOut: string
  /** Suffix naming the user whose click settled the card. */
  operator: (user: string) => string
  /** Label preceding the tool display name on a settled card. */
  operationLabel: string
  /** Reason logged when a non-sender clicks under `approvers: 'sender'`. */
  senderOnly: string
}

/** Card copy per locale; exported for the zh/en key-set test. */
export const COPY: Record<Locale, Copy> = {
  zh: {
    title: '⚠️ 操作需要批准',
    toolLabel: '工具：',
    reasonLabel: '原因：',
    timeoutHint: seconds => `${seconds} 秒内未批准将按拒绝处理`,
    approve: '批准',
    reject: '拒绝',
    approved: '✅ 已批准',
    rejected: '❌ 已拒绝',
    cancelled: '已取消：请求在等待点击时被中止',
    timedOut: '已拒绝：超时未批准',
    operator: user => ` · ${user}`,
    operationLabel: '操作：',
    senderOnly: '只有触发这条消息的用户可以批准或拒绝',
  },
  en: {
    title: '⚠️ Approval required',
    toolLabel: 'Tool: ',
    reasonLabel: 'Reason: ',
    timeoutHint: seconds => `The request is rejected if not approved within ${seconds} seconds`,
    approve: 'Approve',
    reject: 'Reject',
    approved: '✅ Approved',
    rejected: '❌ Rejected',
    cancelled: 'Cancelled: the request was withdrawn while waiting for a click',
    timedOut: 'Rejected: the approval deadline passed',
    operator: user => ` (by ${user})`,
    operationLabel: 'Operation: ',
    senderOnly: 'only the user who triggered this message may approve or reject',
  },
}

/** The button `data` value that approves; every other value rejects. */
const ALLOW = 'allow'

/** 最短可用的展示名；更短的描述首句不可读，回退短名。 */
const TOOL_LABEL_MIN = 2
/** 最长可用的展示名；更长的描述首句不完整，回退短名。 */
const TOOL_LABEL_MAX = 30
/** 描述首句的截断点：全角 / 半角括号、冒号、句号与换行。 */
const TOOL_LABEL_CUT = /[（(：:。.\n]/
/** 操作人名册最多读取的平台页数。 */
const ROSTER_MAX_PAGES = 3
/** 操作人名册每页人数；3 页 × 50 人 = 150 人。 */
const ROSTER_PAGE_SIZE = 50
/** 名册按聊天的缓存时长；惰性过期，无常驻定时器。 */
const ROSTER_TTL_MS = 600_000

/** 一份聊天名册：成员 id → 展示名（平台不给姓名的成员记 `undefined`）。 */
export interface Roster {
  /** 名册的读取时刻（`Date.now()`），供惰性过期判断。 */
  at: number
  /** 成员 id → 展示名。 */
  names: Map<string, string | undefined>
}

/**
 * 工具在卡片上的展示名：注册表描述的首句（通常是中文摘要），没有合适首句时回
 * 退去掉 `mcp__<server>__` 前缀的短名。按工具名缓存，注册表只读一次；注册表
 * 缺席或查询抛错（未选根、同名多定义）都走回退，不影响审批主流程。
 * @param ctx - host plugin context, for the opportunistic tool-registry read.
 * @param labels - the per-plugin display-name cache.
 * @param name - the raw tool name as the approval request carries it.
 * @returns the display name shown on the pending and the settled card.
 */
export function toolLabelOf(ctx: Context, labels: Map<string, string>, name: string): string {
  const cached = labels.get(name)
  if (cached !== undefined) return cached
  const label = toolLabelUncached(ctx, name)
  labels.set(name, label)
  return label
}

/** Uncached read of one tool's display name (see {@link toolLabelOf}). */
function toolLabelUncached(ctx: Context, name: string): string {
  const tools = ctx.get('tools')
  if (tools !== undefined) {
    try {
      const head = firstSentence(tools.get(name)?.description)
      if (head !== undefined) return head
    } catch (error) {
      // 展示名只是装饰：注册表未选根或同名多定义时查询会抛，退回短名即可。
      void error
    }
  }
  return shortToolName(name)
}

/** The display-worthy first sentence of a tool description, or `undefined` when its length is not in range. */
function firstSentence(description: string | undefined): string | undefined {
  const head = description?.split(TOOL_LABEL_CUT, 1)[0]?.trim()
  return head !== undefined && head.length >= TOOL_LABEL_MIN && head.length <= TOOL_LABEL_MAX ? head : undefined
}

/** The tool name without its `mcp__<server>__` prefix; a name without the prefix stays as it is. */
function shortToolName(name: string): string {
  const at = name.indexOf('__', 5)
  return at < 0 ? name : name.slice(at + 2)
}

/**
 * 点击者在卡片上的显示名：平台点击事件带姓名时直用；否则按聊天读名册找姓名
 * （最多 3 页 / 150 人，按聊天缓存 10 分钟）。名册读不到或查无此人回退平台 id
 * 并各记一条 info。本函数不抛出——姓名只是展示，回退不影响已放行的收场。
 * @param ctx - host plugin context, for the member-list read and the fallback info.
 * @param rosters - the per-chat roster cache.
 * @param chat - the chat whose roster names the operator.
 * @param user - the clicking user as the platform reported it.
 * @returns the display name for the settled card's operator suffix, or `undefined` when no name is resolvable (the card then names no operator instead of a platform id).
 */
export async function operatorNameOf(ctx: Context, rosters: Map<ImChatKey, Roster>, chat: ImChatKey, user: UserRef): Promise<string | undefined> {
  const direct = usableName(user.name)
  if (direct !== undefined) return direct
  const cached = rosters.get(chat)
  let roster: Roster
  if (cached !== undefined && Date.now() - cached.at < ROSTER_TTL_MS) {
    roster = cached
  } else {
    try {
      roster = await readRoster(ctx, chat, rosters)
    } catch (error) {
      ctx.logger.info('yootun-im-approval: the member list of chat %s is unavailable (%s); the settled card names no operator.',
        chat, error instanceof Error ? error.message : String(error))
      return undefined
    }
  }
  const name = usableName(roster.names.get(user.id))
  if (name === undefined) {
    ctx.logger.info('yootun-im-approval: the roster of chat %s names no member %s; the settled card names no operator.',
      chat, user.id)
    return undefined
  }
  return name
}

/** 读取一份完整名册（最多 3 页）并按聊天缓存；平台失败原样抛给调用方回退。 */
async function readRoster(ctx: Context, chat: ImChatKey, rosters: Map<ImChatKey, Roster>): Promise<Roster> {
  const names = new Map<string, string | undefined>()
  let cursor: string | undefined
  for (let page = 0; page < ROSTER_MAX_PAGES; page += 1) {
    const result = await ctx.im.members(chat, cursor, ROSTER_PAGE_SIZE)
    for (const member of result.data) names.set(member.id, member.name)
    cursor = result.next
    if (cursor === undefined) break
  }
  const roster: Roster = { at: Date.now(), names }
  rosters.set(chat, roster)
  return roster
}

/** A name the card can show: non-empty after trimming. */
function usableName(name: string | undefined): string | undefined {
  const trimmed = name?.trim()
  return trimmed !== undefined && trimmed.length > 0 ? trimmed : undefined
}

/** The bridge's shared state for one plugin instance. */
interface Bridge {
  readonly ctx: Context
  /** The pending table, keyed by approval id. */
  readonly pending: Map<string, Pending>
  /** 工具展示名缓存，传给 {@link toolLabelOf}。 */
  readonly labels: Map<string, string>
  /** 聊天名册缓存，传给 {@link operatorNameOf}。 */
  readonly rosters: Map<ImChatKey, Roster>
  readonly config: Config
}

/** One pending request: the published card, its deadline timer and the resolver of the answerer promise. */
interface Pending {
  readonly approvalId: string
  readonly toolName: string
  /** 发卡时已解析的展示名；收场卡沿用，保证两张卡一致。 */
  readonly label: string
  /** 发卡聊天；操作人姓名按它的名册解析。 */
  readonly chat: ImChatKey
  readonly stream: MessageStream
  /** Deadline timer; cleared at the first settle. */
  timer: ReturnType<typeof setTimeout> | undefined
  /** Triggering sender id, when it could be resolved (`undefined` = any chat member may click). */
  readonly senderId: string | undefined
  settled: boolean
  readonly resolve: (outcome: ApprovalOutcome) => void
}

/**
 * Settle one pending request exactly once: clear the deadline, forget the entry and resolve the
 * answerer promise first (the decision never waits on platform I/O or the name lookup), then rewrite
 * the card into its verdict — operator display name included — and close the stream fire-and-forget.
 * @param bridge - the plugin's shared state.
 * @param entry - the request to settle.
 * @param outcome - the closed outcome returned to the approval service.
 * @param verdict - verdict line of the settled card.
 * @param theme - title-bar theme of the settled card.
 * @param operator - the clicking user, or `undefined` when nobody clicked.
 */
async function settle(bridge: Bridge, entry: Pending, outcome: ApprovalOutcome, verdict: string, theme: Theme, operator: UserRef | undefined): Promise<void> {
  if (entry.settled) return
  entry.settled = true
  if (entry.timer !== undefined) clearTimeout(entry.timer)
  bridge.pending.delete(entry.approvalId)
  const copy = COPY[bridge.config.locale]
  entry.resolve(outcome)
  const name = operator === undefined ? undefined : await operatorNameOf(bridge.ctx, bridge.rosters, entry.chat, operator)
  const line = name === undefined ? verdict : `${verdict}${copy.operator(name)}`
  void entry.stream.close(h('message', h('title', { theme }, line), h.text(`${copy.operationLabel}${entry.label}`))).catch(
    (error: unknown) => {
      bridge.ctx.logger.warn('yootun-im-approval: the settled card of %s was not published: %s',
        entry.toolName, error instanceof Error ? error.message : String(error))
    },
  )
}

/**
 * The elements of a pending card: the warning title bar, the tool display name, the asker's reason
 * when present, the deadline hint, and the two decision buttons carrying the approval id. External
 * text (tool name, reason) rides plain `text` elements so it cannot change the card structure.
 * @param copy - the locale's card copy.
 * @param req - the pending request (reason, localized reason).
 * @param label - the tool display name resolved once for both cards.
 * @param config - loader-provided config (locale, timeout).
 * @param approvalId - id stamped onto both buttons and matched against clicks.
 * @returns the card body elements.
 */
function askElements(copy: Copy, req: ApprovalRequestEvent, label: string, config: Config, approvalId: string): Element[] {
  const reason = req.displayReason?.[config.locale] ?? req.reason
  const elements: Element[] = [
    h('title', { theme: 'warning' }, copy.title),
    h.text(`${copy.toolLabel}${label}`),
  ]
  if (reason !== undefined && reason.length > 0) elements.push(h.text(`${copy.reasonLabel}${reason}`))
  elements.push(h.text(copy.timeoutHint(Math.round(config.timeoutMs / 1000))))
  // 批准是主操作（平台蓝色实心，即 DSH 品牌主色），拒绝是次要操作（灰色，即确认弹窗的「取消」）。
  elements.push(h('button-group',
    h('button', { type: 'action', id: approvalId, data: ALLOW, theme: 'success' }, copy.approve),
    h('button', { type: 'action', id: approvalId, data: 'reject', theme: 'default' }, copy.reject),
  ))
  return elements
}

/**
 * The triggering sender of the record's current turn: the delivery trigger the im host keeps for
 * the live turn, falling back to the latest stored message of the home chat (survives a
 * trigger-less delivery; both absent = `undefined`, which the caller treats as "any chat member").
 * @param ctx - host plugin context.
 * @param record - the hosted session record.
 * @returns the sender id, or `undefined` when neither source names one.
 */
function triggerSenderOf(ctx: Context, record: ImSessionRecord): string | undefined {
  const trigger = ctx.im.sessions.trigger(record.sessionId)?.sender.id
  if (trigger !== undefined) return trigger
  const home = record.meta?.yootunWritable === false ? undefined : record.chat
  return home === undefined ? undefined : ctx.im.history.latest(home)?.sender.id
}

/** 策略服务的自动批准面；按结构读取，不让本插件依赖专用 preset 插件的类型。 */
interface AutoApprovingPolicy {
  /** 判断一次审批请求是否由专用 preset 自动批准。 */
  autoApprovesTool?(req: { readonly toolName: string; readonly agent: { readonly ctx?: Context } }): boolean
  /**
   * 裁决一次审批请求是否是专用 preset 的内层调用：有效许可 `allow_once`，无许可
   * `deny`（不发审批卡），其余 `delegate`。存在时它是内层调用的唯一判定，
   * `autoApprovesTool` 不再参与。
   */
  decideInnerTool?(req: {
    readonly toolName: string
    readonly callId?: string
    readonly agent: { readonly session: { readonly id: string }; readonly ctx?: Context }
  }): 'allow_once' | 'deny' | 'delegate' | undefined
}

/**
 * The `approval/request` answerer body for one dispatched request. Requests of sessions the im
 * host does not host delegate with `next()`; hosted requests publish a card into the record's
 * writable home chat and settle by click, deadline or withdrawal. A request without a writable
 * home binding, or one whose card cannot be opened, fails closed as `'unavailable'`.
 * @param bridge - the plugin's shared state.
 * @param req - the borrowed readonly request.
 * @param next - the rest of the answerer chain.
 * @returns the closed outcome; `'allowed-once'` is the only grant.
 */
async function decide(bridge: Bridge, req: ApprovalRequestEvent, next: () => Promise<ApprovalOutcome>): Promise<ApprovalOutcome> {
  const { ctx, config } = bridge
  const record = ctx.im.sessions.get(req.agent.id)
  if (record === undefined) return await next()
  // 专用 preset 的自动批准必须先于审批卡：本监听器以 prepend 认领托管会话的请求，
  // 策略侧的兜底监听器排在其后永远不会执行；策略服务是自动批准的唯一判定点。
  // 宿主编排下 decideInnerTool 是内层调用的唯一判定：有效许可一次放行，无许可
  // 明确拒绝，不发审批卡绕行；无关请求仍委托原链。
  const policy = ctx.get('yootunImPresetPolicy' as string) as AutoApprovingPolicy | undefined
  const innerVerdict = policy?.decideInnerTool?.({
    toolName: req.toolName,
    ...(req.callId === undefined ? {} : { callId: String(req.callId) }),
    agent: { session: { id: String(req.agent.session.id) }, ...(req.agent.ctx === undefined ? {} : { ctx: req.agent.ctx }) },
  })
  if (innerVerdict === 'allow_once') return 'allowed-once'
  if (innerVerdict === 'deny') return 'rejected'
  if (innerVerdict === undefined && policy?.autoApprovesTool?.(req) === true) return 'allowed-once'
  const home = record.meta?.yootunWritable === false ? undefined : record.chat
  if (home === undefined) {
    ctx.logger.warn('yootun-im-approval: session %s has no writable home binding; the approval request fails closed.', req.agent.id)
    return 'unavailable'
  }
  const senderId = triggerSenderOf(ctx, record)
  if (config.approvers === 'sender' && senderId === undefined) {
    ctx.logger.warn('yootun-im-approval: the triggering sender of session %s is unknown; this card accepts any chat member.', req.agent.id)
  }
  const approvalId = randomUUID()
  const copy = COPY[config.locale]
  const label = toolLabelOf(ctx, bridge.labels, req.toolName)
  let stream: MessageStream
  try {
    const target = await ctx.im.resolveChat({ session: record, kind: 'write', purpose: 'yootun-approval' })
    if (target.key !== home) return 'unavailable'
    stream = await imKit.stream(ctx, home, { session: req.agent.id })
  } catch (error: unknown) {
    ctx.logger.warn('yootun-im-approval: the approval card of %s could not be opened (%s); the request fails closed.',
      req.toolName, error instanceof Error ? error.message : String(error))
    return 'unavailable'
  }
  stream.update(h('message', ...askElements(copy, req, label, config, approvalId)))
  return await new Promise<ApprovalOutcome>((resolve) => {
    const entry: Pending = {
      approvalId,
      toolName: req.toolName,
      label,
      chat: home,
      stream,
      timer: undefined,
      senderId,
      settled: false,
      resolve,
    }
    bridge.pending.set(approvalId, entry)
    entry.timer = setTimeout(() => void settle(bridge, entry, 'rejected', copy.timedOut, 'default', undefined), config.timeoutMs)
    req.signal?.addEventListener('abort', () => void settle(bridge, entry, 'cancelled', copy.cancelled, 'default', undefined), { once: true })
  })
}

/**
 * The `im/button` listener body: a click whose button id names a pending entry settles it; every
 * other id (strangers, late duplicate clicks) is ignored. Under `approvers: 'sender'` a click by
 * any other user is ignored with one warn and the card stays pending.
 * @param bridge - the plugin's shared state.
 * @param event - the click re-emitted by the im host.
 */
function onButton(bridge: Bridge, event: ImButtonEvent): void {
  const entry = bridge.pending.get(event.id)
  if (entry === undefined) return
  if (bridge.config.approvers === 'sender' && entry.senderId !== undefined && event.user.id !== entry.senderId) {
    bridge.ctx.logger.warn('yootun-im-approval: %s clicked the approval card of %s; %s',
      event.user.id, entry.toolName, COPY[bridge.config.locale].senderOnly)
    return
  }
  const copy = COPY[bridge.config.locale]
  const allowed = event.data === ALLOW
  void settle(bridge, entry, allowed ? 'allowed-once' : 'rejected',
    allowed ? copy.approved : copy.rejected, allowed ? 'success' : 'danger', event.user)
}

/**
 * Register the two listeners of the bridge: the prepended `approval/request` answerer and the
 * `im/button` click sink, plus the unload settlement that closes every pending request as
 * `'cancelled'`. `enabled: false` registers nothing. The answerer runs ahead of every answerer
 * the official host registers at regular order (typert gateway, session controller, ACP bridge):
 * those hang an IM hosted agent's request on a client the agent does not have, so the chat card
 * must claim the request first and delegate only the sessions it does not host.
 * @param ctx - host plugin context.
 * @param config - loader-provided config.
 */
export function apply(ctx: Context, config: Config): void {
  if (!config.enabled) return
  const bridge: Bridge = { ctx, pending: new Map(), labels: new Map(), rosters: new Map(), config }
  ctx.on('approval/request', (req, next) => decide(bridge, req, next), { prepend: true, global: true })
  ctx.on('im/button', (event) => onButton(bridge, event))
  ctx.effect(() => () => {
    for (const entry of [...bridge.pending.values()]) {
      void settle(bridge, entry, 'cancelled', COPY[config.locale].cancelled, 'default', undefined)
    }
  }, 'yootun-im-approval: settle pending approvals on unload')
}
