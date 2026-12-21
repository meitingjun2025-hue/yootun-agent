/**
 * 创作台内部图片拖放载荷（1221 拖入引用实施单）：工作台内的图库/作品 `img`
 * 在 `dragstart` 写入自定义 MIME 的 JSON 载荷，提示词编辑器在 `drop` 按
 * {@linkcode parsePromptDropPayload} 严格形状校验后入库。载荷只含两类可信引
 * 用——图库作品 ID（提交时 Host 按当前员工最终裁决归属）与已在参考草稿的稳
 * 定 key（`drop` 侧再核对在册）；不含任何路径、URL 或跨员工对象，`blob:` /
 * `file:` / `data:` / 外部链接一律不进载荷。源端同时置空 `text/plain`，浏览器
 * 默认投递的对象 URL 载荷（旧版 Chrome 只带 `text/uri-list` + `text/html`）
 * 不会落入任何放置目标。
 * @module
 */
import { isCreativeAssetId, type CreativeAssetId } from './schema.ts'

/** 内部拖放载荷的 MIME（自定义类型；不与任何外部载荷冲突）。 */
export const PROMPT_REF_DROP_MIME = 'application/x-yootun-creative-ref'

/** 一条内部引用：图库作品（按 ID 走图库原图引用）或参考草稿已有项。 */
export type PromptDropRef =
  | { readonly kind: 'gallery'; readonly assetId: CreativeAssetId }
  | { readonly kind: 'draft'; readonly key: string }

/** 载荷整体形状（`v` 是载荷版本；未来不兼容变更递增并只认同版本）。 */
export interface PromptDropPayload {
  readonly v: 1
  readonly refs: readonly PromptDropRef[]
}

/** 单条 key 引用的长度上限（防御异常尺寸的伪造载荷）。 */
const DRAFT_KEY_MAX_CODEPOINTS = 64

/**
 * 解析并严格校验拖放载荷文本：形状不完全一致（版本、数组、字段、品牌 ID 形
 * 状、长度）一律返回 `null`，调用方落到下一级来源（OS 文件、纯文本）。外部
 * 伪造的载荷最多引用当前员工自己的作品 ID，入库后仍经 Host 归属裁决。
 * @param text - the `getData(PROMPT_REF_DROP_MIME)` result.
 * @returns the payload, or `null` when the text is not a valid payload.
 */
export function parsePromptDropPayload(text: string): PromptDropPayload | null {
  if (text === '') return null
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return null
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null
  const record = parsed as Record<string, unknown>
  if (record['v'] !== 1) return null
  const refs = record['refs']
  if (!Array.isArray(refs) || refs.length === 0) return null
  const parsedRefs: PromptDropRef[] = []
  for (const entry of refs) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return null
    const item = entry as Record<string, unknown>
    const kind = item['kind']
    if (kind === 'gallery') {
      const assetId = item['assetId']
      if (typeof assetId !== 'string' || !isCreativeAssetId(assetId)) return null
      parsedRefs.push({ kind: 'gallery', assetId })
      continue
    }
    if (kind === 'draft') {
      const key = item['key']
      if (typeof key !== 'string' || key === '' || [...key].length > DRAFT_KEY_MAX_CODEPOINTS) return null
      parsedRefs.push({ kind: 'draft', key })
      continue
    }
    return null
  }
  return { v: 1, refs: parsedRefs }
}

/** 拖拽写入面（{@linkcode DataTransfer} 的使用子集；测试替身按此实现）。 */
export interface PromptDropDataTransfer {
  /** 写入一类载荷。 */
  setData(type: string, value: string): void
  /** 拖拽效果（写属性）。 */
  effectAllowed: string
}

/**
 * 把内部引用写入拖拽事件（`dragstart` 源端唯一入口）：自定义 MIME 携带载荷，
 * `text/plain` 置空串覆盖浏览器对 `img` 拖拽默认投递的对象 URL 文本（旧版
 * Chrome 只带 `text/uri-list` + `text/html`，同样不会落成 URL 文本）。
 * @param dataTransfer - the drag event payload holder.
 * @param refs - the trusted in-workbench references to carry.
 */
export function setPromptDropPayload(dataTransfer: PromptDropDataTransfer, refs: readonly PromptDropRef[]): void {
  if (refs.length === 0) return
  dataTransfer.setData(PROMPT_REF_DROP_MIME, JSON.stringify({ v: 1, refs }))
  dataTransfer.setData('text/plain', '')
  dataTransfer.effectAllowed = 'copy'
}

/** 绝对 URL 形状（`blob:`/`file:`/`data:`/`http(s)://` 开头；`img` 默认拖拽
 * 的 `text/plain` 恰为该形状，编辑器文本分支据此丢弃、不写进提示词）。 */
const ABSOLUTE_URL_SHAPE = /^(?:blob:|file:|data:|https?:\/\/)/iu

/**
 * 文本是否为绝对 URL 形状（见 {@linkcode ABSOLUTE_URL_SHAPE}）。
 * @param text - the candidate text.
 * @returns whether the text should never be inserted as prompt content.
 */
export function isAbsoluteUrlShape(text: string): boolean {
  return ABSOLUTE_URL_SHAPE.test(text.trim())
}
