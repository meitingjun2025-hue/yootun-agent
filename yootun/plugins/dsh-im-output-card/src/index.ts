/**
 * `@yootun/dsh-im-output-card` — IM 输出渲染器（id `yootun-card`）：托管会话的每个
 * 轮次在聊天里渲染为一张流式卡片——占位首帧、工具行（可选）、文本增量、
 * `done` / `cancelled` / `error` 三种终态；终态刷新失败时补发一条普通消息，
 * 长时间无增量时发一次探测刷新。模型正文按 GFM 源码经 `<markdown>` 元素发出，
 * 由 im-markdown 展开后交各平台模式原生渲染；状态性质的内容（占位、探测、思考、
 * 已停止、出错）一律是纯 `text` 元素，网关文案里的 markdown 记号不会被平台解析。
 * 注册经 `imKit.registerOutput` 挂在 effect 上，随插件释放（设计规格 7.2）。
 * @module @yootun/dsh-im-output-card
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Element, MessageStream } from '@deepseek-ai/cordis-plugin-im-core'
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

/**
 * The GFM source of the final body: every non-blank `text` segment, blank-line joined. A single
 * newline would only be a soft break, so a heading line that follows body text would not parse.
 * @param segments - the segments of one turn.
 * @returns the joined source; empty when the turn produced no visible text.
 */
function sourceOf(segments: readonly ImSegment[]): string {
  return segments
    .filter((segment): segment is Extract<ImSegment, { kind: 'text' }> => segment.kind === 'text' && segment.text.trim().length > 0)
    .map(segment => segment.text)
    .join('\n\n')
}

/**
 * The body elements of a running turn, in segment order: each text segment as one `markdown`
 * element, consecutive tool segments (opt-in) as one list `markdown`, reasoning segments (opt-in)
 * as plain `text` lines.
 * @param segments - the segments recorded so far.
 * @param config - the renderer configuration.
 * @param copy - the locale's card copy.
 * @returns the body elements; empty when no segment has visible content yet.
 */
function runningElements(segments: readonly ImSegment[], config: Config, copy: CardCopy): Element[] {
  const elements: Element[] = []
  const pushSource = (source: string): void => {
    if (source.trim().length > 0) elements.push(h.markdown(source))
  }
  let tools: string[] = []
  const flushTools = (): void => {
    if (tools.length === 0) return
    pushSource(tools.join('\n'))
    tools = []
  }
  for (const segment of segments) {
    if (segment.kind === 'text') {
      flushTools()
      pushSource(segment.text)
    } else if (segment.kind === 'reasoning' && config.showReasoning) {
      flushTools()
      elements.push(h.text(`${copy.reasoning}: ${segment.text}`))
    } else if (segment.kind === 'tool' && config.showTools) {
      const status = segment.status === 'running' ? copy.toolRunning : segment.status === 'done' ? copy.toolDone : copy.toolError
      tools.push(`- ${segment.name} (${status})`)
    }
  }
  flushTools()
  return elements
}

/**
 * The body elements of a settled turn: `done` keeps only the final text; `cancelled` and `error`
 * lead with a plain `text` status line (gateway failure texts carry markdown lookalikes) above the
 * generated text as one `markdown` element.
 * @param activity - the settled turn snapshot.
 * @param config - the renderer configuration.
 * @returns the body elements.
 */
function settledElements(activity: ImActivity, config: Config): Element[] {
  const copy = COPY[config.locale]
  const source = sourceOf(activity.segments)
  if (activity.status === 'done') {
    return source.length > 0 ? [h.markdown(source)] : [h.text(config.placeholder)]
  }
  if (activity.status === 'cancelled') {
    return source.length > 0 ? [h.text(copy.stopped), h.markdown(source)] : [h.text(copy.stopped)]
  }
  const line = `${copy.failed}: ${activity.error ?? copy.failed}`
  return source.length > 0 ? [h.text(line), h.markdown(source)] : [h.text(line)]
}

/**
 * The whole card body of one activity snapshot: the running elements, or the terminal state's
 * content (`done` keeps only the final text; `cancelled` and `error` annotate what was generated).
 * A body without any visible content falls back to the placeholder as a `text` element.
 * @param activity - the turn snapshot to render.
 * @param config - the renderer configuration.
 * @returns the card body elements.
 */
function elementsOf(activity: ImActivity, config: Config): Element[] {
  if (activity.status === 'running') {
    const elements = runningElements(activity.segments, config, COPY[config.locale])
    return elements.length === 0 ? [h.text(config.placeholder)] : elements
  }
  return settledElements(activity, config)
}

/** One open turn's rendering state: the stream, the latest body elements and the probe timer. */
interface Turn {
  /** Resolves with the stream once `io.stream()` settles (open failure included). */
  opening: Promise<MessageStream | undefined>
  /** The stream once opened; `undefined` when the open failed. */
  stream: MessageStream | undefined
  /** The body elements the stream currently shows (or should show once opened). */
  body: Element[]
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
        body: elementsOf(activity, config),
        probe: undefined,
        ended: false,
      }
      // Consecutive probes of an unchanged body must stay visible on the platform: the stream
      // scheduler skips publications whose serialized payload equals what is already shown, so each
      // probe refresh carries the running count since the last real increment, as a trailing text
      // line that changes the payload.
      let probeCount = 0
      const publish = (body: readonly Element[]): void => {
        turn.stream?.update(h('message', ...body))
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
          publish([...turn.body, h.text(`${copy.probing}${copy.probeOpen}${String(probeCount)}${copy.probeClose}`)])
          armProbe()
        }, config.probeIntervalMs)
        turn.probe.unref()
      }
      armProbe()
      return {
        update(next, _change): void {
          turn.body = elementsOf(next, config)
          probeCount = 0
          publish(turn.body)
          armProbe()
        },
        async end(next): Promise<void> {
          turn.ended = true
          if (turn.probe !== undefined) clearTimeout(turn.probe)
          turn.body = elementsOf(next, config)
          const stream = await turn.opening
          const final = h('message', ...turn.body)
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
