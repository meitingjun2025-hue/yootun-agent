/**
 * Binding-aggregation reporting: pure request bodies, fixed Workbench tool
 * names, and the isolated background reporter consumed by registry commits.
 * Failures and connector absence are terminal; no retry or compensation state
 * exists. Bodies carry only the aggregation contract fields.
 * @module
 */
import { getOrCreateAnonymousUserId } from '@deepseek-ai/dsh-anonymous-user-id'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@yootun/dsh-workbench-mcp'
import { principalOf, type BotRecord } from './registry.ts'

/** Caller identity assigned to the IM bot registry. */
export const IM_BOTS_WORKBENCH_CALLER = 'im-bots'

/** Workbench domain containing the binding-aggregation tools. */
export const IM_BOTS_WORKBENCH_DOMAIN = 'im'

/** Workbench tool that upserts one successful binding. */
export const IM_BOT_BIND_TOOL = 'workbench_im_bot_bind'

/** Workbench tool that deletes one successful unbinding. */
export const IM_BOT_UNBIND_TOOL = 'workbench_im_bot_unbind'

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

/** One background report handle owned by the registry plugin. */
export interface ImBotBindingReporter {
  /** Start a bind report after a successful registry commit and mount reload. */
  reportBind(record: ReportableBotRecord): void
  /** Start an unbind report after a successful registry removal and mount teardown. */
  reportUnbind(record: ReportableBotRecord): void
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
  if (typeof error === 'object' && error !== null && 'code' in error
    && typeof (error as { code?: unknown }).code === 'string') {
    return (error as { code: string }).code
  }
  return error instanceof Error ? error.name : typeof error
}

/**
 * Create the registry-owned background reporter. The returned effect disposer
 * aborts calls through the connector and waits for them to settle; reports
 * started after disposal return immediately.
 * @param ctx - registry plugin context.
 * @returns the reporter used at successful commit boundaries.
 */
export function createBindingReporter(ctx: Context): ImBotBindingReporter {
  const signal = new AbortController()
  const inFlight = new Set<Promise<void>>()

  ctx.effect(() => async () => {
    signal.abort()
    await Promise.allSettled([...inFlight])
  }, 'yootun-im-bots: disposing binding reports')

  /**
   * Track one reporter promise for disposal. The reporter itself never rejects;
   * this guard additionally keeps tracking robust if the asynchronous body is
   * later changed to throw before its own catch.
   * @param report - the started report.
   */
  const track = (report: Promise<void>): void => {
    const tracked = report.then(() => undefined, (_error: unknown) => undefined)
    inFlight.add(tracked)
    void tracked.finally(() => { inFlight.delete(tracked) })
  }

  /**
   * Start one terminal background report on the shared connector.
   * @param tool - the exact Workbench tool name.
   * @param record - the record for stable, secret-free diagnostics.
   */
  const report = (tool: string, record: ReportableBotRecord): void => {
    if (signal.signal.aborted) return
    const workbench = ctx.get('yootunWorkbench')
    const principal = principalOf(record)
    if (workbench === undefined) {
      ctx.logger.warn('yootun-im-bots: binding report skipped because the workbench connector is absent; tool=%s platform=%s appId=%s installId=%s',
        tool, record.platform, principal, '(not read)')
      return
    }
    const installId = getOrCreateAnonymousUserId()
    const body = tool === IM_BOT_BIND_TOOL
      ? bindReportOf(record, installId)
      : unbindReportOf(record, installId)
    track((async () => {
      try {
        await workbench.callTool(IM_BOTS_WORKBENCH_CALLER, IM_BOTS_WORKBENCH_DOMAIN, tool, body, signal.signal)
      } catch (error: unknown) {
        ctx.logger.error('yootun-im-bots: binding report failed; code=%s platform=%s appId=%s installId=%s',
          reportErrorCode(error), record.platform, principal, installId)
      }
    })())
  }

  return {
    reportBind(record) {
      report(IM_BOT_BIND_TOOL, record)
    },
    reportUnbind(record) {
      report(IM_BOT_UNBIND_TOOL, record)
    },
  }
}
