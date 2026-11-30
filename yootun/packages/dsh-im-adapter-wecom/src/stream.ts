/**
 * 流式驱动（设计规格 5.7）：自写 `edit` 驱动（core 的 `createEditDriver` 不带
 * 时间窗），把 markdown 模式的载荷改写为 `aibot_respond_msg` 流式帧——`open`
 * 发首帧（`finish: false`）并记录 `openedAt` / `streamId`，`tick` 在
 * `stream.rotateAfterMs` 之前全量刷新、之后直接返回（平台 10 分钟硬关的提前
 * 量），`close` 发 `finish: true` 终态；终态之后任何 tick 一律返回（终态不可
 * 变）。平台对超窗或过期的刷新回 `846608`（分类 `limit`），向上抛出后由 core
 * 走 recall-and-resend：`deletePart` 以续接提示收尾旧流，最终回答作为新消息
 * 送达。`budget` 把令牌桶余量与时间窗一起交给 core 的调度器。
 * @module @yootun/cordis-plugin-im-adapter-wecom/stream
 */
import {
  PlatformError, type MessageHandle, type ModeTypes, type Prepared, type StreamDriver, type StreamTickContext,
} from '@deepseek-ai/cordis-plugin-im-core'
import type { WecomBot } from './bot.ts'
import type { WecomPayload, WecomStreamState } from './send.ts'
import { asPayload, passiveReferrer, streamStateOf } from './send.ts'
import { reqid } from './reqid.ts'

/** Driver options; tests inject a manual clock (`rotateAfterMs` and budgets read it). */
export interface WecomStreamDriverOptions {
  now?: () => number
}

/**
 * The one stream driver of the adapter (`markdown` mode only, passive replies
 * only). Stateless: the per-stream bookkeeping lives in `handle.state`
 * ({@link WecomStreamState}).
 * @param bot - the adapter (its `sendPayload` / `editPayload`, configuration and rate gate).
 * @param options - injected clock for tests.
 * @returns the driver.
 */
export function createWecomStreamDriver(bot: WecomBot, options: WecomStreamDriverOptions = {}): StreamDriver {
  const now = options.now ?? (() => Date.now())
  return {
    strategy: 'edit',
    async open(_first: Prepared<ModeTypes['draft']>, payload: unknown, ctx: StreamTickContext): Promise<MessageHandle> {
      const referrer = passiveReferrer(ctx.target.referrer, bot.config.reply.windowMs, now())
      if (!referrer) {
        throw new PlatformError('invalid', 'wecom: a streamed reply needs a fresh message referrer (passive replies only)', {
          published: 'no',
        })
      }
      const content = markdownContentOf(payload)
      const streamId = reqid('stream')
      const part = await bot.sendPayload(streamPayload(streamId, false, content), ctx.target, {
        index: 0,
        options: ctx.options,
        previous: [],
      })
      const state: WecomStreamState = {
        openedAt: now(),
        streamId,
        frame: referrer,
        lastContent: content,
        finished: false,
      }
      return {
        bot: bot.id,
        target: ctx.target,
        mode: ctx.mode,
        parts: [part],
        createdAt: state.openedAt,
        edits: 0,
        content: ctx.content,
        state,
      }
    },
    async tick(handle: MessageHandle, change: { payload: unknown }, _ctx: StreamTickContext): Promise<void> {
      const state = streamStateOf(handle)
      if (!state || state.finished) return
      // 平台自首帧起 10 分钟硬关：`rotateAfterMs` 是提前量，过窗后不再刷新（设计 4.3/5.7）。
      if (now() >= state.openedAt + bot.config.stream.rotateAfterMs) return
      const content = markdownContentOf(change.payload)
      handle.edits += 1
      await bot.editPayload(handle.parts[0]!, streamPayload(state.streamId, false, content), handle)
      state.lastContent = content
    },
    async close(handle: MessageHandle, last: { payload: unknown }, _ctx: StreamTickContext): Promise<void> {
      const state = streamStateOf(handle)
      if (!state || state.finished) return
      const content = markdownContentOf(last.payload)
      handle.edits += 1
      // 终态失败（846608 → limit）原样上抛：core 转入 recall-and-resend，不会丢终态。
      await bot.editPayload(handle.parts[0]!, streamPayload(state.streamId, true, content), handle)
      state.finished = true
      state.lastContent = content
    },
    budget(handle: MessageHandle): { updatesLeft?: number; until?: number } {
      const state = streamStateOf(handle)
      if (!state) return {}
      const until = state.openedAt + bot.config.stream.rotateAfterMs
      // 令牌桶余量“推算到窗口末”：当前令牌加上到 rotateAfter 之间的回填量。core
      // 调度器把剩余更新摊满整个时间窗（span / updatesLeft），只报当前快照会把
      // 每次刷新拉长到窗口长度；报回填容量后摊派节奏落在 stream.intervalMs 附近。
      const remaining = Math.max(0, until - now())
      const minute = bot.sendGate.tokensOf(handle.target.chat.id).minute
        + (remaining / 60_000) * bot.config.rate.perMinute
      const hour = bot.sendGate.tokensOf(handle.target.chat.id).hour
        + (remaining / 3_600_000) * bot.config.rate.perHour
      return {
        updatesLeft: Math.max(0, Math.floor(Math.min(minute, hour))),
        until,
      }
    },
  }
}

/** One stream command body. */
function streamPayload(streamId: string, finish: boolean, content: string): WecomPayload {
  return { msgtype: 'stream', stream: { id: streamId, finish, content } }
}

/**
 * The markdown text a driver frame carries: the stream driver publishes
 * markdown payloads only (the stream opens in the markdown mode).
 * @param payload - the serialized payload of one stream state.
 * @returns the markdown content.
 * @throws PlatformError `invalid` for a payload the stream cannot carry.
 */
export function markdownContentOf(payload: unknown): string {
  const body = asPayload(payload)
  if (body.msgtype !== 'markdown') {
    throw new PlatformError('invalid', `wecom: the stream driver carries markdown payloads only, not ${body.msgtype}`, {
      published: 'no',
    })
  }
  return body.markdown.content
}
