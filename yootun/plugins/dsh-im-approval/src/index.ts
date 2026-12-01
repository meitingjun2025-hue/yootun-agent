/**
 * `@yootun/dsh-im-approval` — IM 审批卡桥接：托管会话的需审批工具调用在会话的
 * 可写主绑定聊天里出一张「批准 / 拒绝」卡片，点按钮即决定，工具继续或失败。
 *
 * 应答面以 `{ prepend: true }` 注册 `approval/request` 瀑布监听：官方宿主的应
 * 答者（typert 网关、session-controller、ACP 桥）把请求挂给各自的客户端，IM
 * 托管 agent 没有这样的客户端，不抢在它们前面就会永久挂起。非托管会话一律
 * `next()` 委托，官方面行为不变。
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
 * `'cancelled'` 收场；同一请求只收场一次。
 *
 * 失败面：会话没有可写主绑定、发卡打开失败都按 `'unavailable'` 收场
 * （fail-closed）；平台调用 fire-and-forget，失败记 warn，绝不把异常抛进审批
 * 服务（抛出会被官方归一为 `'unavailable'`，收容必须发生在返回之前）。卡片
 * 文案全部是纯 `text` 元素：工具名与原因是外部文本，纯文本保证它们不改变卡片
 * 结构。
 * @module @yootun/dsh-im-approval
 */
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { h, type Element, type MessageStream } from '@deepseek-ai/cordis-plugin-im-core'
import type { ImButtonEvent, ImSessionRecord } from '@deepseek-ai/dsh-im'
import type { ApprovalOutcome, ApprovalRequestEvent } from '@deepseek-ai/dsh-user-approval/types'
import { imKit } from '@yootun/dsh-im-kit'
import z from '@deepseek-ai/schemastery'

/** Cordis function-plugin name. */
export const name = 'yootun-im-approval'

/** Host services required before the bridge registers. */
export const inject = ['im']

/** Who may settle an approval card by clicking. */
export type Approvers = 'sender' | 'chat'

/** Copy language of the approval card. */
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
  /** First line of a pending card. */
  title: string
  /** Label preceding the tool name. */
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
    operator: user => `（操作人 ${user}）`,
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
    senderOnly: 'only the user who triggered this message may approve or reject',
  },
}

/** The button `data` value that approves; every other value rejects. */
const ALLOW = 'allow'

/** One pending request: the published card, its deadline timer and the resolver of the answerer promise. */
interface Pending {
  readonly approvalId: string
  readonly toolName: string
  readonly stream: MessageStream
  /** Deadline timer; cleared at the first settle. */
  timer: ReturnType<typeof setTimeout> | undefined
  /** Triggering sender id, when it could be resolved (`undefined` = any chat member may click). */
  readonly senderId: string | undefined
  settled: boolean
  readonly resolve: (outcome: ApprovalOutcome) => void
}

/**
 * Settle one pending request exactly once: clear the deadline, forget the entry, resolve the
 * answerer promise (the decision never waits on platform I/O), then rewrite the card into its
 * verdict and close the stream fire-and-forget.
 * @param ctx - host plugin context, for the warn of a refused verdict publication.
 * @param pending - the pending table.
 * @param entry - the request to settle.
 * @param config - loader-provided config (copy locale).
 * @param outcome - the closed outcome returned to the approval service.
 * @param verdict - verdict line of the settled card.
 * @param operator - the clicking user, or `undefined` when nobody clicked.
 */
function settle(
  ctx: Context,
  pending: Map<string, Pending>,
  entry: Pending,
  config: Config,
  outcome: ApprovalOutcome,
  verdict: string,
  operator: string | undefined,
): void {
  if (entry.settled) return
  entry.settled = true
  if (entry.timer !== undefined) clearTimeout(entry.timer)
  pending.delete(entry.approvalId)
  const copy = COPY[config.locale]
  const line = operator === undefined ? verdict : `${verdict}${copy.operator(operator)}`
  entry.resolve(outcome)
  void entry.stream.close(h('message', h.text(line), h.text(`${copy.toolLabel}${entry.toolName}`))).catch(
    (error: unknown) => {
      ctx.logger.warn('yootun-im-approval: the settled card of %s was not published: %s',
        entry.toolName, error instanceof Error ? error.message : String(error))
    },
  )
}

/**
 * The elements of a pending card: the title, the tool line, the asker's reason when present, the
 * deadline hint, and the two decision buttons carrying the approval id. External text (tool name,
 * reason) rides plain `text` elements so it cannot change the card structure.
 * @param copy - the locale's card copy.
 * @param req - the pending request (tool name, reason, localized reason).
 * @param config - loader-provided config (locale, timeout).
 * @param approvalId - id stamped onto both buttons and matched against clicks.
 * @returns the card body elements.
 */
function askElements(copy: Copy, req: ApprovalRequestEvent, config: Config, approvalId: string): Element[] {
  const reason = req.displayReason?.[config.locale] ?? req.reason
  const elements: Element[] = [h.text(copy.title), h.text(`${copy.toolLabel}${req.toolName}`)]
  if (reason !== undefined && reason.length > 0) elements.push(h.text(`${copy.reasonLabel}${reason}`))
  elements.push(h.text(copy.timeoutHint(Math.round(config.timeoutMs / 1000))))
  elements.push(h('button-group',
    h('button', { type: 'action', id: approvalId, data: ALLOW, theme: 'success' }, copy.approve),
    h('button', { type: 'action', id: approvalId, data: 'reject', theme: 'danger' }, copy.reject),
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
  const home = record.bindings.find(binding => binding.writable && binding.home === true)
  return home === undefined ? undefined : ctx.im.history.latest(home.chat)?.sender.id
}

/**
 * The `approval/request` answerer body for one dispatched request. Requests of sessions the im
 * host does not host delegate with `next()`; hosted requests publish a card into the record's
 * writable home chat and settle by click, deadline or withdrawal. A request without a writable
 * home binding, or one whose card cannot be opened, fails closed as `'unavailable'`.
 * @param ctx - host plugin context.
 * @param pending - the pending table, keyed by approval id.
 * @param config - loader-provided config.
 * @param req - the borrowed readonly request.
 * @param next - the rest of the answerer chain.
 * @returns the closed outcome; `'allowed-once'` is the only grant.
 */
async function decide(
  ctx: Context,
  pending: Map<string, Pending>,
  config: Config,
  req: ApprovalRequestEvent,
  next: () => Promise<ApprovalOutcome>,
): Promise<ApprovalOutcome> {
  const record = ctx.im.sessions.get(req.agent.id)
  if (record === undefined) return await next()
  const home = record.bindings.find(binding => binding.writable && binding.home === true)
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
  let stream: MessageStream
  try {
    stream = await imKit.stream(ctx, home.chat, { session: req.agent.id })
  } catch (error: unknown) {
    ctx.logger.warn('yootun-im-approval: the approval card of %s could not be opened (%s); the request fails closed.',
      req.toolName, error instanceof Error ? error.message : String(error))
    return 'unavailable'
  }
  stream.update(h('message', ...askElements(copy, req, config, approvalId)))
  return await new Promise<ApprovalOutcome>((resolve) => {
    const entry: Pending = {
      approvalId,
      toolName: req.toolName,
      stream,
      timer: undefined,
      senderId,
      settled: false,
      resolve,
    }
    pending.set(approvalId, entry)
    entry.timer = setTimeout(() => settle(ctx, pending, entry, config, 'rejected', copy.timedOut, undefined), config.timeoutMs)
    req.signal?.addEventListener('abort', () => settle(ctx, pending, entry, config, 'cancelled', copy.cancelled, undefined), { once: true })
  })
}

/**
 * The `im/button` listener body: a click whose button id names a pending entry settles it; every
 * other id (strangers, late duplicate clicks) is ignored. Under `approvers: 'sender'` a click by
 * any other user is ignored with one warn and the card stays pending.
 * @param ctx - host plugin context.
 * @param pending - the pending table, keyed by approval id.
 * @param config - loader-provided config.
 * @param event - the click re-emitted by the im host.
 */
function onButton(ctx: Context, pending: Map<string, Pending>, config: Config, event: ImButtonEvent): void {
  const entry = pending.get(event.id)
  if (entry === undefined) return
  if (config.approvers === 'sender' && entry.senderId !== undefined && event.user.id !== entry.senderId) {
    ctx.logger.warn('yootun-im-approval: %s clicked the approval card of %s; %s',
      event.user.id, entry.toolName, COPY[config.locale].senderOnly)
    return
  }
  const copy = COPY[config.locale]
  const allowed = event.data === ALLOW
  settle(ctx, pending, entry, config, allowed ? 'allowed-once' : 'rejected', allowed ? copy.approved : copy.rejected, event.user.id)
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
  const pending = new Map<string, Pending>()
  ctx.on('approval/request', (req, next) => decide(ctx, pending, config, req, next), { prepend: true })
  ctx.on('im/button', (event) => onButton(ctx, pending, config, event))
  ctx.effect(() => () => {
    for (const entry of [...pending.values()]) {
      settle(ctx, pending, entry, config, 'cancelled', COPY[config.locale].cancelled, undefined)
    }
  }, 'yootun-im-approval: settle pending approvals on unload')
}
