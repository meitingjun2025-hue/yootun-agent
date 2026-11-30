/**
 * `@yootun/dsh-im-output-card` — IM 输出渲染器（id `yootun-card`）：托管会话的每个
 * 轮次在聊天里渲染为一张流式卡片——占位首帧、工具行（可选）、文本增量、
 * `done` / `cancelled` / `error` 三种终态；终态刷新失败时补发一条普通消息，
 * 长时间无增量时发一次探测刷新。注册经 `imKit.registerOutput` 挂在 effect 上，
 * 随插件释放（设计规格 7.2）。
 * @module @yootun/dsh-im-output-card
 */
import type { Context } from '@deepseek-ai/cordis'
import type { MessageStream } from '@deepseek-ai/cordis-plugin-im-core'
import { h } from '@deepseek-ai/cordis-plugin-im-core'
import type {
  ImActivity, ImOutputRenderer, ImSegment, ImTurnOutput,
} from '@deepseek-ai/dsh-im'
import { imKit } from '@yootun/dsh-im-kit'
import z from '@deepseek-ai/schemastery'

/** Cordis function-plugin name. */
export const name = 'yootun-im-output-card'

/** Host services required before the renderer registers. */
export const inject = ['im']

/** Output renderer configuration (design spec 7.2). */
export interface Config {
  /** Append one line per tool call while the turn runs. */
  showTools: boolean
  /** Include reasoning segments in the card. */
  showReasoning: boolean
  /** Refresh the card after this much silence so watchers see progress (ms). */
  probeIntervalMs: number
  /** First frame text of the placeholder stream. */
  placeholder: string
  /** Card copy language. */
  locale: 'zh' | 'en'
}

export const Config = z.object({
  showTools: z.boolean().default(false).description('轮次运行中逐行追加工具调用。'),
  showReasoning: z.boolean().default(false).description('卡片中包含推理片段。'),
  probeIntervalMs: z.natural().min(1000).role('ms').default(2 * 60 * 1000).description('无增量超过该时长后发一次探测刷新。'),
  placeholder: z.string().default('正在处理…').description('流式首帧占位文本。'),
  locale: z.union(['zh', 'en'] as const).default('zh').description('卡片文案语言。'),
}).description('IM 流式卡片渲染设置')

/** The card copy strings one locale needs; every deployment-visible sentence lives here. */
interface CardCopy {
  /** Line shown above the kept text of a cancelled turn. */
  stopped: string
  /** Prefix of the readable failure line of an errored turn. */
  failed: string
  /** Probe line prefix appended to an unchanged card; the probe count in the locale's parens follows it, separator included. */
  probing: string
  /** Paren opening the probe count (full-width in zh, half-width in en). */
  probeOpen: string
  /** Paren closing the probe count. */
  probeClose: string
  /** Status word of a tool call still running. */
  toolRunning: string
  /** Status word of a finished tool call. */
  toolDone: string
  /** Status word of a failed tool call. */
  toolError: string
  /** Label prefix of a reasoning segment. */
  reasoning: string
}

/** Card copy per locale; new sentences must be added to both entries. */
const COPY: Record<Config['locale'], CardCopy> = {
  zh: {
    stopped: '已停止，保留已生成的部分：',
    failed: '出错了',
    probing: '仍在处理…',
    probeOpen: '（',
    probeClose: '）',
    toolRunning: '运行中',
    toolDone: '完成',
    toolError: '失败',
    reasoning: '思考',
  },
  en: {
    stopped: 'Stopped; the output generated so far is kept:',
    failed: 'Something went wrong',
    probing: 'Still working… ',
    probeOpen: '(',
    probeClose: ')',
    toolRunning: 'running',
    toolDone: 'done',
    toolError: 'failed',
    reasoning: 'Thinking',
  },
}

/** The text of every `text` segment of one turn, in order. */
function textOf(segments: readonly ImSegment[]): string {
  return segments.filter(segment => segment.kind === 'text').map(segment => segment.text).join('\n')
}

/**
 * The body lines of a running turn: reasoning (opt-in), tool lines (opt-in) and assistant text, in
 * segment order.
 * @param segments - the segments recorded so far.
 * @param config - the renderer configuration.
 * @param copy - the locale's card copy.
 * @returns one string per card line; empty when no segment has content yet.
 */
function runningLines(segments: readonly ImSegment[], config: Config, copy: CardCopy): string[] {
  const lines: string[] = []
  for (const segment of segments) {
    if (segment.kind === 'text') {
      lines.push(segment.text)
    } else if (segment.kind === 'reasoning' && config.showReasoning) {
      lines.push(`${copy.reasoning}: ${segment.text}`)
    } else if (segment.kind === 'tool' && config.showTools) {
      const status = segment.status === 'running' ? copy.toolRunning : segment.status === 'done' ? copy.toolDone : copy.toolError
      lines.push(`- ${segment.name} (${status})`)
    }
  }
  return lines.filter(line => line.trim().length > 0)
}

/**
 * The whole card body of one activity snapshot: the running rendering, or the terminal state's
 * content (`done` keeps only the final text; `cancelled` and `error` annotate what was generated).
 * @param activity - the turn snapshot to render.
 * @param config - the renderer configuration.
 * @returns the card body text.
 */
function bodyOf(activity: ImActivity, config: Config): string {
  const copy = COPY[config.locale]
  if (activity.status === 'running') {
    const lines = runningLines(activity.segments, config, copy)
    return lines.length === 0 ? config.placeholder : lines.join('\n')
  }
  const text = textOf(activity.segments)
  if (activity.status === 'done') return text.trim().length > 0 ? text : config.placeholder
  if (activity.status === 'cancelled') {
    return text.trim().length > 0 ? `${copy.stopped}\n${text}` : copy.stopped
  }
  const reason = activity.error ?? copy.failed
  return text.trim().length > 0 ? `${copy.failed}: ${reason}\n${text}` : `${copy.failed}: ${reason}`
}

/** One open turn's rendering state: the stream, the latest body and the probe timer. */
interface Turn {
  /** Resolves with the stream once `io.stream()` settles (open failure included). */
  opening: Promise<MessageStream | undefined>
  /** The stream once opened; `undefined` when the open failed. */
  stream: MessageStream | undefined
  /** The body text the stream currently shows (or should show once opened). */
  body: string
  /** Scheduled probe refresh; cleared at `end`. */
  probe: ReturnType<typeof setTimeout> | undefined
  /** Set once the terminal state was published, so late probes do nothing. */
  ended: boolean
}

/**
 * Build the `yootun-card` renderer: one streaming card per turn, refreshed from activity snapshots,
 * probed on silence, and closed into the turn's terminal state.
 * @param config - the renderer configuration.
 * @returns the renderer `imKit.registerOutput` accepts.
 */
function createRenderer(config: Config): ImOutputRenderer {
  return {
    id: 'yootun-card',
    begin(activity, io): ImTurnOutput {
      const copy = COPY[config.locale]
      const turn: Turn = {
        opening: Promise.resolve(undefined),
        stream: undefined,
        body: bodyOf(activity, config),
        probe: undefined,
        ended: false,
      }
      // Consecutive probes of an unchanged body must stay visible on the platform: the stream
      // scheduler skips publications whose payload equals what is already shown, so each probe
      // refresh carries the running count since the last real increment.
      let probeCount = 0
      const publish = (body: string): void => {
        turn.stream?.update(h('message', h.text(body)))
      }
      turn.opening = io.stream().then((stream) => {
        turn.stream = stream
        publish(turn.body)
        return stream
      }, () => undefined)
      const armProbe = (): void => {
        if (turn.probe !== undefined) clearTimeout(turn.probe)
        // A long quiet turn still shows movement: republish the body with a probe line after the
        // silence window. `unref` keeps a pending probe from holding the process open.
        turn.probe = setTimeout(() => {
          turn.probe = undefined
          if (turn.ended) return
          probeCount += 1
          publish(`${turn.body}\n${copy.probing}${copy.probeOpen}${String(probeCount)}${copy.probeClose}`)
          armProbe()
        }, config.probeIntervalMs)
        turn.probe.unref()
      }
      armProbe()
      return {
        update(next, _change): void {
          turn.body = bodyOf(next, config)
          probeCount = 0
          publish(turn.body)
          armProbe()
        },
        async end(next): Promise<void> {
          turn.ended = true
          if (turn.probe !== undefined) clearTimeout(turn.probe)
          turn.body = bodyOf(next, config)
          const stream = await turn.opening
          const final = h('message', h.text(turn.body))
          if (stream === undefined) {
            // The stream never opened (grants refused it): publish the terminal state as one message.
            await io.send(final)
            return
          }
          try {
            await stream.close(final)
          } catch (closeError: unknown) {
            // The terminal update was refused (platform limit, window closed): resend the final card
            // as an ordinary message so the chat still sees how the turn ended.
            await io.send(final).catch(() => {
              throw closeError
            })
          }
        },
      }
    },
  }
}

/**
 * Register the `yootun-card` output renderer through `imKit.registerOutput`. The registration rides
 * an effect, so disposing the plugin releases the renderer id.
 * @param ctx - host plugin context.
 * @param config - loader-provided config.
 */
export function apply(ctx: Context, config: Config): void {
  imKit.registerOutput(ctx, createRenderer(config))
}
