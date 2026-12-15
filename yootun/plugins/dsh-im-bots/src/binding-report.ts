/**
 * Binding-aggregation reporting: pure request bodies, fixed Workbench tool
 * names, and the serialized background reporter consumed by registry commits.
 * A reservation freezes the request body at the registry commit (inside the
 * write chain) and queues it behind its full triple's tail — the irreversible
 * digest of install id, platform and principal, so a binding under one
 * installation identity is never settled by another identity's receipt — and
 * remote writes land in local commit order regardless of when mounts or
 * teardowns finish; distinct triples run in parallel. The reservation is
 * admitted only after its mount or teardown step succeeded, and it must have
 * an explicit release path for every failure, stop, or missing dependency — a
 * step failure settles the report as definitely-not-sent without holding the
 * next one hostage. Receipts are verified against the frozen target (bind: a
 * `binding` row carrying the triple; unbind: a boolean `removed`) before a
 * pending verification mark is cleared; a rejection before the write path
 * never blocks a later item, while an outcome without a reliable receipt —
 * including the server's own failure projections, whose write may already have
 * committed — keeps its mark even when a later write clearly succeeded (a
 * bind overwrites the mutable fields, so the later success cannot prove the
 * earlier one harmless). A settled slot keeps only the minimal verification
 * facts the later clearing verdicts read, and a converged target drops them
 * entirely. Failures are terminal; no retry or compensation state exists.
 * Bodies carry only the aggregation contract fields, and diagnostics log
 * stable codes with the irreversible target digest — never credentials,
 * install ids, raw principals, or request bodies.
 * @module
 */
import { getOrCreateAnonymousUserId } from '@deepseek-ai/dsh-anonymous-user-id'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@yootun/dsh-workbench-mcp'
import { WorkbenchMcpError, type ToolCallOutcome } from '@yootun/dsh-workbench-mcp'
import { principalOf, type BotRecord } from './registry.ts'
import { targetDigestOf, type BindingVerificationLedger, type VerificationAction } from './binding-verify.ts'

/** Caller identity assigned to the IM bot registry. */
export const IM_BOTS_WORKBENCH_CALLER = 'im-bots'

/** Workbench domain containing the binding-aggregation tools. */
export const IM_BOTS_WORKBENCH_DOMAIN = 'im'

/** Workbench tool that upserts one successful binding. */
export const IM_BOT_BIND_TOOL = 'workbench_im_bot_bind'

/** Workbench tool that deletes one successful unbinding. */
export const IM_BOT_UNBIND_TOOL = 'workbench_im_bot_unbind'

/**
 * The Workbench stable codes that mean the call was definitely not processed by
 * the server's write path: local gates before the wire (not activated, no
 * credential service, tool denied or unadvertised) and the transport rejecting
 * the credentials before any tool ran (401 / 403). Everything else leaves
 * whether the write landed unknown — including `workbench_call_failed` (the
 * server's tool reported failure after its write path may already have
 * committed) and `workbench_protocol_error` (a result-validation failure
 * projects from a response the server produced, plus endpoint-level 4xx whose
 * reach into the write path varies), which the registry therefore treats as
 * unknown outcomes and keeps pending.
 */
const DEFINITE_REJECTION_CODES: ReadonlySet<string> = new Set([
  'workbench_not_activated',
  'workbench_credential_unavailable',
  'workbench_tool_denied',
  'workbench_tool_unavailable',
  'workbench_unauthorized',
])

/** The fields of a record that binding aggregation may read. */
export type ReportableBotRecord = Pick<
  BotRecord,
  'id' | 'platform' | 'appId' | 'botId' | 'label' | 'enabled' | 'createdAt' | 'endpoint'
>

/** Fixed request body for {@linkcode IM_BOT_BIND_TOOL}. */
export interface ImBotBindReport {
  /** The harness-home-scoped anonymous installation id. */
  installId: string
  /** Platform id from the registry record. */
  platform: string
  /** The registry record's platform principal. */
  appId: string
  /** User-facing display label. */
  botLabel: string
  /** Local first-binding time. */
  boundAt: string
  /** Whether the binding is enabled. */
  enabled: boolean
  /** Binding-time endpoint; absent when the record has none. */
  endpoint?: string
}

/** Fixed request body for {@linkcode IM_BOT_UNBIND_TOOL}. */
export interface ImBotUnbindReport {
  /** The harness-home-scoped anonymous installation id. */
  installId: string
  /** Platform id from the deleted record. */
  platform: string
  /** The deleted record's platform principal. */
  appId: string
}

/** One commit-time reservation of a background binding report. */
export interface ImBindingReportReservation {
  /**
   * Admit the report for dispatch after its mount or teardown succeeded.
   * One-shot; a later call does nothing.
   */
  release(): void
  /**
   * Settle the report as definitely not sent after its mount or teardown step
   * failed (or the plugin stopped). One-shot; a later release does nothing.
   */
  abandon(): void
}

/** The reservation face the registry consumes at successful commit boundaries. */
export interface ImBotBindingReporter {
  /**
   * Reserve one bind report at the registry commit: freeze the request body,
   * queue it behind the full triple's tail, and write the pending verification
   * mark. Call inside the write chain once the commit is durable.
   * @param record - the committed registry record (snapshot, not kept by reference).
   * @returns the one-shot completion handle.
   */
  reserveBind(record: ReportableBotRecord): ImBindingReportReservation
  /**
   * Reserve one unbind report from the record before its deletion, after the
   * removal commit is durable. The frozen target takes effect only because the
   * caller reserves it after the delete succeeded.
   * @param record - the deleted registry record (snapshot, not kept by reference).
   * @returns the one-shot completion handle.
   */
  reserveUnbind(record: ReportableBotRecord): ImBindingReportReservation
}

/**
 * How one queued report ended. `unsent` / `refused` are definite non-deliveries
 * (never dispatched, or rejected before the write path); `unknown` covers every
 * outcome without a reliable receipt; `confirmed` is a receipt matching the
 * frozen target.
 */
type ReportOutcome = 'confirmed' | 'unsent' | 'refused' | 'unknown'

/**
 * One queued report's tool and its matching frozen body as a discriminated
 * pair: narrowing the tool narrows the body, so the receipt verification reads
 * the exact body type without an assertion.
 */
type ReportPayload =
  | { readonly tool: typeof IM_BOT_BIND_TOOL; readonly body: ImBotBindReport }
  | { readonly tool: typeof IM_BOT_UNBIND_TOOL; readonly body: ImBotUnbindReport }

/** One queued report with its frozen body, admission gate, and settle state. */
interface QueuedReport {
  /** The verification action this report settles. */
  action: VerificationAction
  /** The exact Workbench tool with its matching frozen body. */
  payload: ReportPayload
  /** The frozen platform of the target. */
  platform: string
  /** The frozen platform principal of the target. */
  appId: string
  /**
   * The irreversible digest of the full triple (install id, platform,
   * principal): the queue key every report of one binding chains behind and
   * the verification target every clearing verdict reads.
   */
  target: string
  /** The one-shot admission gate resolved by release / abandon. */
  gate: PromiseWithResolvers<void>
  /** Whether release or abandon already ran. */
  admitted: boolean
  /** Whether the admission was an abandon (settle without dispatch). */
  abandoned: boolean
  /** Whether the report reached a terminal outcome. */
  finalized: boolean
  /** The terminal outcome; meaningful once finalized. */
  outcome: ReportOutcome
  /** The verified unbind receipt of a confirmed unbind; absent for binds. */
  receipt?: 'present' | 'absent' | undefined
  /** The pending verification mark's ledger id. */
  ledgerId: string
  /** Resolves once the mark's write attempt settled. */
  persisted: Promise<void>
}

/**
 * The minimal verification facts one settled report leaves behind: enough for
 * every later clearing verdict (which earlier marks are unknown, which are
 * definitely unsent, and which ids they clear by), nothing else. The frozen
 * body, gate and promises die with the report; only these fields are kept.
 */
interface SettledReportFact {
  /** Discriminates the settled fact from a live queued report. */
  readonly fact: true
  /** The settled report's verification action. */
  readonly action: VerificationAction
  /** The settled report's terminal outcome. */
  readonly outcome: ReportOutcome
  /** The settled report's clear handle. */
  readonly ledgerId: string
  /**
   * Whether a settled clearing verdict has already cleared this fact's pending
   * mark. An unknown fact whose mark is cleared this way is converged — no
   * landing of it can change the target's outcome any more — so it neither
   * blocks a later `removed:false` convergence nor keeps the backlog alive;
   * an unknown bind is never cleared by any verdict, so it always blocks.
   */
  markCleared: boolean
}

/** One target's backlog entry: a live report or the facts of a settled one. */
type BacklogEntry = QueuedReport | SettledReportFact

/** The reservation handed out once the reporter stopped receiving: every face is a no-op. */
const STOPPED_RESERVATION: ImBindingReportReservation = {
  release(): void {},
  abandon(): void {},
}

/**
 * Assemble the fixed bind body from the committed record. The principal is
 * read with the registry's normal precedence and no credential or preference
 * data can enter the projection.
 * @param record - the committed registry record.
 * @param installId - the installation id read by the caller.
 * @returns the exact bind request body.
 */
export function bindReportOf(record: ReportableBotRecord, installId: string): ImBotBindReport {
  return {
    installId,
    platform: record.platform,
    appId: principalOf(record),
    botLabel: record.label,
    boundAt: record.createdAt,
    enabled: record.enabled,
    ...(record.endpoint !== undefined ? { endpoint: record.endpoint } : {}),
  }
}

/**
 * Assemble the fixed unbind body from the deleted record.
 * @param record - the deleted registry record.
 * @param installId - the installation id read by the caller.
 * @returns the exact unbind request body.
 */
export function unbindReportOf(record: ReportableBotRecord, installId: string): ImBotUnbindReport {
  return {
    installId,
    platform: record.platform,
    appId: principalOf(record),
  }
}

/**
 * Project an error to its stable Workbench code when available; otherwise use
 * the error name. Messages are deliberately omitted so endpoint query strings,
 * transport details, and credentials cannot enter the log.
 * @param error - the reporter failure.
 * @returns the stable code or the error's own name/type.
 */
function reportErrorCode(error: unknown): string {
  if (error instanceof WorkbenchMcpError) return error.code
  if (typeof error === 'object' && error !== null && 'code' in error
    && typeof (error as { code?: unknown }).code === 'string') {
    return (error as { code: string }).code
  }
  return error instanceof Error ? error.name : typeof error
}

/**
 * Whether one unknown value is a plain record.
 * @param value - the unknown value.
 * @returns whether it is a non-array object.
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Verify one bind receipt against the frozen target: the structured output
 * must carry a `binding` row whose install / platform / principal triple equals
 * the frozen body. A promise success without the row, with another target, or a
 * business refusal never confirms.
 * @param result - the tool's output projection.
 * @param body - the frozen bind body.
 * @returns whether the receipt confirms the frozen target.
 */
function bindReceiptConfirms(result: ToolCallOutcome, body: ImBotBindReport): boolean {
  if (!isRecord(result.structuredContent)) return false
  const binding = result.structuredContent.binding
  if (!isRecord(binding)) return false
  return binding.installId === body.installId
    && binding.platform === body.platform
    && binding.appId === body.appId
}

/**
 * Read one unbind receipt: `removed: true` (the row existed and was deleted),
 * `removed: false` (the row did not exist when processed), or unknown when the
 * boolean is absent or the payload is unusable.
 * @param result - the tool's output projection.
 * @returns the receipt reading.
 */
function unbindReceiptOf(result: ToolCallOutcome): 'present' | 'absent' | 'unknown' {
  if (!isRecord(result.structuredContent)) return 'unknown'
  if (result.structuredContent.removed === true) return 'present'
  if (result.structuredContent.removed === false) return 'absent'
  return 'unknown'
}

/**
 * Create the registry-owned background reporter.
 *
 * Clearing rules per settled report (a cleared mark loses its pending hint, a
 * kept mark stays in the status projection): a confirmed receipt clears itself
 * plus the strictly earlier entries it makes factually redundant — a bind
 * confirmation clears only the earlier binds that definitely never reached the
 * write path, because a bind overwrites the mutable fields and an earlier
 * unknown one may still land afterwards; an unbind deleting an existing row
 * clears earlier unbinds (a later landing deletes again) and earlier definite
 * non-deliveries of binds, but keeps earlier unknown binds (they may still
 * land afterwards); an unbind answering "absent" converges the whole binding
 * only when neither an earlier unknown report nor a restored pending mark
 * exists — an earlier unknown unbind whose mark a later `removed:true` already
 * cleared is converged (no landing of it can change the outcome) and does not
 * block. Restored marks from a previous process count as unknown: their
 * outcome can no longer be learned, and a later bind confirmation never
 * settles them. A report restored from disk is never dispatched again.
 * @param ctx - registry plugin context.
 * @param ledger - the verification ledger the reservations mark and clear.
 * @returns the reporter used at successful commit boundaries.
 */
export function createBindingReporter(ctx: Context, ledger: BindingVerificationLedger): ImBotBindingReporter {
  const signal = new AbortController()
  const inFlight = new Set<Promise<void>>()
  /** The per-target tails: a target's settled promise chains its next report. */
  const tails = new Map<string, Promise<void>>()
  /**
   * Every report of one target in reservation order. A settled slot collapses
   * to its {@linkcode SettledReportFact} in place — the frozen body, gate and
   * promises are released with the report, and only the facts the later
   * clearing verdicts read survive.
   */
  const byTarget = new Map<string, BacklogEntry[]>()

  ctx.effect(() => async () => {
    // 卸载次序：停止接收（abort）→ 使全部未放行预留结束（abandon）→ 取消已
    // 发出等待（abort 已作用于它们）→ 等所有队列、在途请求与核对标记写入结算。
    signal.abort()
    for (const backlog of byTarget.values()) {
      for (const entry of backlog) {
        if ('fact' in entry) continue
        if (!entry.admitted) {
          entry.admitted = true
          entry.abandoned = true
          entry.gate.resolve()
        }
      }
    }
    await Promise.allSettled([...inFlight])
    await ledger.flush()
  }, 'yootun-im-bots: disposing binding reports')

  /**
   * Track one reporter promise for disposal. The reporter never rejects; this
   * guard additionally keeps tracking robust if a settle path is later changed
   * to throw before its own handling.
   * @param settled - the queue slot promise.
   */
  const track = (settled: Promise<void>): void => {
    const tracked = settled.then(() => undefined, (_error: unknown) => undefined)
    inFlight.add(tracked)
    void tracked.finally(() => { inFlight.delete(tracked) })
  }

  /**
   * Set the cleared flag on every backlog fact whose mark a settled verdict
   * just cleared, so later convergence and recycling verdicts read the
   * per-fact state instead of the outcome alone.
   * @param backlog - the target's backlog.
   * @param ids - the ledger ids the verdict cleared.
   */
  const settleCleared = (backlog: BacklogEntry[] | undefined, ids: ReadonlySet<string>): void => {
    for (const entry of backlog ?? []) {
      if ('fact' in entry && ids.has(entry.ledgerId)) entry.markCleared = true
    }
  }

  /**
   * Drop one target's backlog once every entry is a settled fact whose pending
   * mark a verdict has cleared, and no pending mark remains on the target: all
   * its clearing verdicts have converged (unsent/refused and unknown facts
   * converge the same way once their mark is cleared; a live report or a
   * never-cleared unknown — always an unknown bind — keeps the facts).
   * @param target - the target digest to recycle.
   */
  const recycleTargetIfConverged = (target: string): void => {
    const backlog = byTarget.get(target)
    if (backlog === undefined) return
    if (!backlog.every(entry => 'fact' in entry && entry.markCleared)) return
    if (ledger.hasPending(target)) return
    byTarget.delete(target)
  }

  /**
   * Settle one report exactly once and apply the clearing rules of its outcome.
   * The backlog slot collapses to the report's minimal facts in place; only
   * facts are read from here on, so a queue slot promise is never held.
   * @param item - the settling report.
   * @param outcome - the terminal outcome.
   */
  const finalize = (item: QueuedReport, outcome: ReportOutcome): void => {
    if (item.finalized) return
    item.finalized = true
    item.outcome = outcome
    const backlog = byTarget.get(item.target)
    if (backlog !== undefined) {
      const index = backlog.indexOf(item)
      if (index >= 0) backlog[index] = { fact: true, action: item.action, outcome, ledgerId: item.ledgerId, markCleared: false }
    }
    // 未确认的结局只保留自己的标记：本地成功、上报失败 → 登记待核对。
    if (outcome !== 'confirmed') return
    if (item.payload.tool === IM_BOT_BIND_TOOL) {
      // bind 的远端写入覆盖名称、接入点、时间与启用状态：本项成功不证明更早的
      // 未知 bind 无害（它可能更晚落库覆盖新值），只随清明确未送达的更早 bind
      // 与自己。恢复条目与未知一样视为可能更晚落库，保留。
      const ids = new Set([item.ledgerId])
      if (backlog !== undefined) {
        for (const entry of backlog) {
          if (!('fact' in entry)) continue
          if (entry.action === 'bind' && (entry.outcome === 'unsent' || entry.outcome === 'refused')) {
            ids.add(entry.ledgerId)
          }
        }
      }
      settleCleared(backlog, ids)
      void ledger.clear(entry => !entry.restored && entry.target === item.target && ids.has(entry.id))
      recycleTargetIfConverged(item.target)
      return
    }
    if (item.receipt === 'present') {
      // 解绑明确删除：更早 unbind 无论是否落库结果都是不存在，随之清除；更早
      // bind 只有明确未送达的随之清除，未知 bind 保留（可能更晚落库使绑定复活）；
      // 上个进程的恢复条目只清 unbind（bind 可能更晚落库）。
      const ids = new Set([item.ledgerId])
      if (backlog !== undefined) {
        for (const entry of backlog) {
          if (!('fact' in entry)) continue
          if (entry.action === 'unbind' || entry.outcome === 'unsent' || entry.outcome === 'refused') {
            ids.add(entry.ledgerId)
          }
        }
      }
      settleCleared(backlog, ids)
      void ledger.clear(entry => entry.target === item.target
        && (entry.restored ? entry.action === 'unbind' : ids.has(entry.id)))
      recycleTargetIfConverged(item.target)
      return
    }
    // removed=false：仅当同目标没有更早的未收敛未知报告（其标记仍保留——已被
    // 后续明确解绑收敛的未知不再阻断）、也没有恢复条目时，目标确认不存在，整键
    // 收敛；否则本项自身保持待核对。同目标队列保证本项派发时更早项已全部结算，
    // backlog 里剩下的都是事实。
    const hasEarlierUnknown = (backlog ?? []).some(entry => 'fact' in entry && entry.outcome === 'unknown' && !entry.markCleared)
    if (hasEarlierUnknown || ledger.hasRestored(item.target)) return
    const ids = new Set([item.ledgerId])
    if (backlog !== undefined) {
      for (const entry of backlog) {
        if ('fact' in entry) ids.add(entry.ledgerId)
      }
    }
    settleCleared(backlog, ids)
    void ledger.clear(entry => entry.target === item.target && !entry.restored && ids.has(entry.id))
    recycleTargetIfConverged(item.target)
  }

  /**
   * Dispatch one admitted report and verify its receipt. Every path settles.
   * Diagnostics carry the stable code and the irreversible target digest —
   * never the install id, the platform principal, or any request body field.
   * @param item - the admitted report.
   */
  const runReport = async (item: QueuedReport): Promise<void> => {
    await item.persisted
    if (item.abandoned) return finalize(item, 'unsent')
    if (signal.signal.aborted) return finalize(item, 'unsent')
    const workbench = ctx.get('yootunWorkbench')
    if (workbench === undefined) {
      ctx.logger.warn('yootun-im-bots: binding report skipped because the workbench connector is absent; tool=%s platform=%s target=%s',
        item.payload.tool, item.platform, item.target)
      return finalize(item, 'unsent')
    }
    try {
      const result = await workbench.callTool(IM_BOTS_WORKBENCH_CALLER, IM_BOTS_WORKBENCH_DOMAIN, item.payload.tool, item.payload.body, signal.signal)
      if (item.payload.tool === IM_BOT_BIND_TOOL) {
        finalize(item, bindReceiptConfirms(result, item.payload.body) ? 'confirmed' : 'unknown')
        return
      }
      const receipt = unbindReceiptOf(result)
      if (receipt === 'unknown') {
        finalize(item, 'unknown')
        return
      }
      item.receipt = receipt
      finalize(item, 'confirmed')
    } catch (error: unknown) {
      finalize(item, error instanceof WorkbenchMcpError && DEFINITE_REJECTION_CODES.has(error.code) ? 'refused' : 'unknown')
      ctx.logger.error('yootun-im-bots: binding report failed; code=%s platform=%s target=%s',
        reportErrorCode(error), item.platform, item.target)
    }
  }

  /**
   * Reserve one report: freeze the body, write the pending mark, and chain
   * behind the target's tail behind the admission gate. A reservation arriving
   * after the reporter stopped is refused up front: no installation id is
   * minted, no mark is written, and nothing joins the queues.
   * @param record - the committed or deleted record (snapshot, not kept).
   * @param action - the report's verification action.
   * @returns the one-shot admission handle.
   */
  const reserve = (record: ReportableBotRecord, action: VerificationAction): ImBindingReportReservation => {
    if (signal.signal.aborted) return STOPPED_RESERVATION
    const installId = getOrCreateAnonymousUserId()
    const platform = record.platform
    const appId = principalOf(record)
    // 目标摘要与队列键同源：完整三元组（安装标识、平台、主体）派生同一个
    // 不可逆摘要——更换安装身份是另一个队列与另一个核对目标，双方互不清除。
    const target = targetDigestOf(installId, platform, appId)
    // 先冻结请求体（判别对），再登记待核对标记：两者都来自同一份快照值，
    // record 引用不被保留，后续更新不会改写已冻结的报告。
    const item: QueuedReport = {
      action,
      payload: action === 'bind'
        ? { tool: IM_BOT_BIND_TOOL, body: bindReportOf(record, installId) }
        : { tool: IM_BOT_UNBIND_TOOL, body: unbindReportOf(record, installId) },
      platform,
      appId,
      target,
      gate: Promise.withResolvers(),
      admitted: false,
      abandoned: false,
      finalized: false,
      outcome: 'unsent',
      ledgerId: '',
      persisted: Promise.resolve(),
    }
    const addition = ledger.add({ platform, target, action })
    item.ledgerId = addition.id
    item.persisted = addition.persisted
    const backlog = byTarget.get(target) ?? []
    backlog.push(item)
    byTarget.set(target, backlog)
    const previous = tails.get(target) ?? Promise.resolve()
    const settled = previous.then(() => item.gate.promise).then(() => runReport(item))
    tails.set(target, settled)
    void settled.then(() => {
      // 只有索引仍指向自己时才能移除尾部（后项已把自己的槽位写入索引）。
      if (tails.get(target) === settled) tails.delete(target)
    })
    track(settled)
    return {
      release() {
        if (item.admitted) return
        item.admitted = true
        item.gate.resolve()
      },
      abandon() {
        if (item.admitted) return
        item.admitted = true
        item.abandoned = true
        item.gate.resolve()
      },
    }
  }

  return {
    reserveBind(record) {
      return reserve(record, 'bind')
    },
    reserveUnbind(record) {
      return reserve(record, 'unbind')
    },
  }
}
