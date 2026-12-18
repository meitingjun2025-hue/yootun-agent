/**
 * `@yootun/dsh-im-output-text` — IM 输出渲染器（id `yootun-text`，设计规格
 * 7.2）：托管会话的每个轮次在聊天里以纯文本终稿一次发送，不分段刷中间态——
 * 微信主动消息有服务端条数额度（设计规格 4.7），延迟刷中间态既浪费额度又不
 * 可靠。终态规则：`done` 发已生成文本（按出现顺序空行拼接；去首尾空白后为空
 * 不发送——模型只有工具调用、没有文本输出）；`error` 发已生成文本加固定出错
 * 行；`cancelled` 发已生成文本加固定停止行（文本为空不发送）。发送用
 * `io.send`（经 core → 平台文本模式 assemble 分段）；发送失败直接抛给宿主的
 * 输出登记处记录投递失败，不吞错、不重试。`showTools` 开启时终稿在正文后附
 * 一行去重、按首次出现排序的工具清单。注册经 `imKit.registerOutput` 挂在
 * effect 上，随插件释放。本渲染器对任何平台都可选用（目录条目的 `output`
 * 决定谁用它），源码不含平台字面量。
 * @module @yootun/dsh-im-output-text
 */
import type { Context } from '@deepseek-ai/cordis'
import { h } from '@deepseek-ai/cordis-plugin-im-core'
import type { ImActivity, ImOutputRenderer, ImSegment, ImTurnOutput } from '@deepseek-ai/dsh-im'
import { defaultSanitizeErrorPresets, imKit } from '@yootun/dsh-im-kit'
import z from '@deepseek-ai/schemastery'

/** Cordis function-plugin name. */
export const name = 'yootun-im-output-text'

/** Host services required before the renderer registers. */
export const inject = ['im']

/** Output renderer configuration (design spec 7.2). */
export interface Config {
  /** Copy language of the status suffixes (error / cancelled) and the tool line. */
  locale: 'zh' | 'en'
  /** Append one deduplicated tool-name line to the final body. */
  showTools: boolean
  /**
   * Sessions on these agent presets render a failed turn as one fixed readable
   * line: the raw turn error can carry internal ids or provider text, and the
   * multi-image video flow answers end users directly. Presets outside the list
   * keep the raw error text in the failure line.
   */
  sanitizeErrorPresets: readonly string[]
}

export const Config = z.object({
  locale: z.union(['zh', 'en'] as const).default('zh').description('终稿状态后缀（出错 / 已停止）与工具清单行的文案语言。'),
  showTools: z.boolean().default(false).description('终稿在正文后附一行已调用工具清单（去重、按首次出现排序）。'),
  sanitizeErrorPresets: z.array(z.string()).default(defaultSanitizeErrorPresets()).description('这些 agent 预设的出错轮次只发固定提示行，不在聊天里出现原始错误文本（可能含内部标识或上游信息）；清单外的预设维持原行为。'),
}).description('IM 纯文本渲染设置（id yootun-text）')

/** The copy strings one locale needs; every deployment-visible sentence lives here. */
interface TextCopy {
  /** Prefix of the readable failure line of an errored turn (the error text follows it). */
  failed: string
  /** The error text when the turn carries none. */
  unknownError: string
  /** The whole failure line of an errored turn under sanitized presets; no raw error text. */
  sanitizedFailed: string
  /** The suffix line of a cancelled turn. */
  stopped: string
  /** Label prefix of the tool line (the comma-joined names follow it). */
  tools: string
}

/** Copy per locale; new sentences must be added to both entries. */
const COPY: Record<Config['locale'], TextCopy> = {
  zh: {
    failed: '［处理出错］',
    unknownError: '未知错误',
    sanitizedFailed: '［处理出错］本次处理没有完成，请稍后重试。',
    stopped: '［已停止］',
    tools: '已调用工具：',
  },
  en: {
    failed: '[Processing error] ',
    unknownError: 'unknown error',
    sanitizedFailed: '[Processing error] The turn did not finish. Please try again later.',
    stopped: '[Stopped]',
    tools: 'Tools used: ',
  },
}

/**
 * The text of a settled turn: every `text` segment in order, blank-line
 * joined. Blank-line joins keep the segments' own paragraphing (a single
 * newline would read as a soft break on the platform).
 * @param segments - the segments of one turn.
 * @returns the joined text (may be blank).
 */
function textOf(segments: readonly ImSegment[]): string {
  return segments
    .filter((segment): segment is Extract<ImSegment, { kind: 'text' }> => segment.kind === 'text')
    .map(segment => segment.text)
    .join('\n\n')
}

/**
 * The tool names of a turn: deduplicated, in first-appearance order.
 * @param segments - the segments of one turn.
 * @returns the names.
 */
function toolNamesOf(segments: readonly ImSegment[]): string[] {
  const names: string[] = []
  for (const segment of segments) {
    if (segment.kind !== 'tool') continue
    if (!names.includes(segment.name)) names.push(segment.name)
  }
  return names
}

/**
 * Whether this turn's session sits on a preset whose errors render sanitized:
 * the preset comes from the hosted session record's composition.
 * @param activity - the settled turn snapshot.
 * @param config - the renderer configuration.
 * @returns the failure line must not carry the raw error text when true.
 */
function sanitizedOf(activity: ImActivity, config: Config): boolean {
  const preset = activity.session.composition?.agentPreset
  return preset !== undefined && config.sanitizeErrorPresets.includes(preset)
}

/**
 * The final body of a settled turn: the generated text plus the status suffix
 * of the terminal state, plus the tool line when `showTools` is on. `done`
 * keeps only the text (a blank body sends nothing); `cancelled` sends nothing
 * without generated text; `error` always carries the failure line — under
 * sanitized presets one fixed sentence, elsewhere the raw error text.
 * @param activity - the settled turn snapshot.
 * @param config - the renderer configuration.
 * @returns the text to send, or `undefined` when nothing must be sent.
 */
function bodyOf(activity: ImActivity, config: Config): string | undefined {
  const copy = COPY[config.locale]
  const text = textOf(activity.segments)
  const hasText = text.trim().length > 0
  let body: string
  if (activity.status === 'done') {
    if (!hasText) return undefined
    body = text
  } else if (activity.status === 'cancelled') {
    if (!hasText) return undefined
    body = `${text}\n\n${copy.stopped}`
  } else {
    const line = sanitizedOf(activity, config)
      ? copy.sanitizedFailed
      : `${copy.failed}${activity.error ?? copy.unknownError}`
    body = hasText ? `${text}\n\n${line}` : line
  }
  if (config.showTools) {
    const names = toolNamesOf(activity.segments)
    if (names.length > 0) body += `\n\n${copy.tools}${names.join(', ')}`
  }
  return body
}

/**
 * Build the `yootun-text` renderer: one plain-text publication per turn, at
 * the turn's terminal state only.
 * @param config - the renderer configuration.
 * @returns the renderer `imKit.registerOutput` accepts.
 */
export function createRenderer(config: Config): ImOutputRenderer {
  return {
    id: 'yootun-text',
    begin(_activity, io): ImTurnOutput {
      return {
        update(_next, _change): void {
          // 中间态不发布：微信的主动消息额度（设计规格 4.7）要求轮次只在终态发送。
        },
        async end(next): Promise<void> {
          const body = bodyOf(next, config)
          if (body === undefined) return
          // 发送失败直接上抛：宿主的输出登记处记录投递失败（不吞错、不重试）。
          await io.send(h('message', h.text(body)))
        },
      }
    },
  }
}

/**
 * Register the `yootun-text` output renderer through `imKit.registerOutput`.
 * The registration rides an effect, so disposing the plugin releases the
 * renderer id.
 * @param ctx - host plugin context.
 * @param config - loader-provided config.
 */
export function apply(ctx: Context, config: Config): void {
  imKit.registerOutput(ctx, createRenderer(config))
}
