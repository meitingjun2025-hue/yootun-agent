/**
 * Agent 面 `ask` 决策的文案（分册 08 §4.3；1215 实施单 §3.8）。英文同时作为
 * 模型可见的 `reason`；`displayReason` 供审批卡片按界面语言显示，未提供的
 * 语言回退英文。图片创建的文案额外展示张数与按受理张数占用额度的费用风险，
 * 不拼接任何请求内容；顶层 `count` 非法的调用在审批前直接拒绝。
 * @module
 */
import type { PreToolDecision } from '@deepseek-ai/dsh-tools'
import type { AgentToolClass } from './guard.ts'
import type { ImageTaskCount } from './image-count.ts'

/** The policy classes that ask for approval; each has one text per locale. */
export type AskTextKind = Exclude<AgentToolClass, 'read'>

/** English texts; each line is also the model-facing `reason`. */
const en = {
  'task-write': (tool: string): string => `yootun tool "${tool}" starts or changes a remote task and may incur model fees`,
  'schedule-write': (tool: string): string => `yootun tool "${tool}" writes a douyin publish schedule record on the server`,
  unknown: (tool: string): string => `yootun agent tool "${tool}" is not yet classified; confirm before use`,
} satisfies Record<AskTextKind, (tool: string) => string>

/** 图片创建的数量化英文文案；同一句也是模型可见的 `reason`。 */
const enImageTask = {
  imageTaskWrite: (tool: string, count: ImageTaskCount): string =>
    `yootun tool "${tool}" will generate ${count === 1 ? '1 image' : `${String(count)} images`}; quota is reserved per accepted image and model fees may apply`,
} as const

/** 中文文案；键与英文逐项对应，缺项即类型报错。 */
const zh = {
  'task-write': (tool: string): string => `yootun 工具「${tool}」会启动或变更远端任务，可能产生模型费用`,
  'schedule-write': (tool: string): string => `yootun 工具「${tool}」会在服务端写入一条抖音发布排期记录`,
  unknown: (tool: string): string => `yootun 工具「${tool}」尚未归类，使用前请确认`,
} satisfies typeof en

/** 图片创建的数量化中文文案；与英文逐项对应。 */
const zhImageTask = {
  imageTaskWrite: (tool: string, count: ImageTaskCount): string =>
    `yootun 工具「${tool}」本次将生成 ${String(count)} 张图片，按受理张数占用额度，可能产生模型费用`,
} as const

/**
 * Build one `ask` decision for a policy class: the model-facing English
 * reason plus the approval-card text of each supported locale.
 * @param kind - the asking policy class.
 * @param tool - the server-side tool name shown in every text.
 * @returns the pre-execute ask decision.
 */
export function askDecision(kind: AskTextKind, tool: string): PreToolDecision {
  return { kind: 'ask', reason: en[kind](tool), displayReason: { en: en[kind](tool), zh: zh[kind](tool) } }
}

/**
 * Build one `ask` decision for the image-create tool: the classification
 * stays `task-write`, but the card states the requested image count and the
 * per-accepted-image quota and fee risk. The model-facing `reason` stays
 * English and equals `displayReason.en`; the request itself is never quoted.
 * @param tool - the server-side tool name shown in every text.
 * @param count - the narrowed top-level image count.
 * @returns the pre-execute ask decision.
 */
export function imageTaskAskDecision(tool: string, count: ImageTaskCount): PreToolDecision {
  const english = enImageTask.imageTaskWrite(tool, count)
  return { kind: 'ask', reason: english, displayReason: { en: english, zh: zhImageTask.imageTaskWrite(tool, count) } }
}

/**
 * Build one `deny` decision for an invalid top-level image count: the call
 * fails loudly with the violation before any approval or quota is touched,
 * and the card never shows an invented count.
 * @param tool - the server-side tool name shown in the reason.
 * @param violation - the English violation sentence from the count resolver.
 * @returns the pre-execute deny decision.
 */
export function imageCountDenial(tool: string, violation: string): PreToolDecision {
  return { kind: 'deny', reason: `yootun tool "${tool}" was denied: ${violation}` }
}
