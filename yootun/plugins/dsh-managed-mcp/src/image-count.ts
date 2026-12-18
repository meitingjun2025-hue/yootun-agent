/**
 * 图片创建工具顶层 `count` 的只读收窄（1215 实施单 §2.2/§3.8）。只服务会话
 * guard 的审批文案与非法值拒绝：不改写入参、不参与工具分类（分类仍只看
 * 名称）、不预校验 `request` 内部——入参 schema 与越界受理由服务端裁决。
 * 非法值一律拒绝：不回退成 1 显示，也不放行执行。
 * @module
 */

/** 一次图片批次允许的张数（严格整数 1–4）。 */
export type ImageTaskCount = 1 | 2 | 3 | 4

/** 顶层 `count` 的收窄结果：合法张数，或一条不含入参回显的拒绝理由。 */
export type ImageTaskCountResolution =
  | { readonly ok: true; readonly count: ImageTaskCount }
  | { readonly ok: false; readonly violation: string }

/** Type guard for the strict integer range 1–4 accepted by the contract. */
function isImageTaskCount(value: unknown): value is ImageTaskCount {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 4
}

/**
 * Read only the top-level `count` of one image-create call's parsed
 * arguments. An absent key (including a payload without the key) defaults to
 * 1 per the published contract; a present-but-invalid value fails closed so
 * it is never displayed as 1 nor executed. Nested `request.count` is not
 * read: the service rejects it as an undeclared field.
 * @param args - the frozen parsed arguments of the pending call.
 * @returns the accepted count, or an English rejection reason.
 */
export function resolveImageTaskCount(args: unknown): ImageTaskCountResolution {
  if (typeof args !== 'object' || args === null || !('count' in args)) return { ok: true, count: 1 }
  const value: unknown = args.count
  if (isImageTaskCount(value)) return { ok: true, count: value }
  return { ok: false, violation: describeCountViolation(value) }
}

/** One sentence naming the exact violation; never echoes a nested payload. */
function describeCountViolation(value: unknown): string {
  if (value === null) return 'count must be an integer from 1 to 4, but it is null'
  if (typeof value === 'boolean') return `count must be an integer from 1 to 4, but it is the boolean ${String(value)}`
  if (typeof value === 'string') return 'count must be an integer from 1 to 4, not a numeric string; send the number itself'
  if (typeof value === 'number' && !Number.isInteger(value)) return `count must be an integer from 1 to 4, but it is the non-integer ${String(value)}`
  if (typeof value === 'number') return `count must be an integer from 1 to 4, but it is ${String(value)}`
  return 'count must be an integer from 1 to 4; omit it for a single image'
}
