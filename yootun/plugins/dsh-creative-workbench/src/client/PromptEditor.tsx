/**
 * 创作台提示词编辑器（画板 A/F 右栏的提示词输入；1221 实施单 @ 引用参考图）：
 * 受控纯展示组件——段落事实源由 props 传入，键入与粘贴经解析回写
 * `onChange`，不持有业务状态。职责分界——
 *
 * - 行内参考标签：`contenteditable=false` 的原子 span（缩略图 + 『图片N』，
 *   不可拆分、整体删除、可重复引用），`data-ref-tag` 稳定绑定参考项 key，
 *   绝不以数字、文件名或正则从普通文字反推引用。标签编号与失效样式由
 *   `refItems` 投影派生：重排 / 移除 / 清空 / 图库作品删除后就地更新显示，
 *   失效标签明示『已失效』（不指向任何图片、不复用旧缩略图）。
 * - DOM 是编辑表面的事实源：内部编辑只解析回写（不整树重渲染，光标与输入
 *   法合成不受扰）；props 段落引用变化（历史回填、清空）才整体重建。结构
 *   变更（插入标签、纯文本粘贴）走 `document.execCommand`，保留浏览器原生
 *   撤销栈；Backspace 删除标签与文本编辑同为原生行为。
 * - @ 浮层：光标前紧邻 `@` / 全角 `＠`（IME 合成落盘后检测；合成中不触发；
 *   前一字符为字母数字的邮箱形态不触发）且存在就绪参考时弹出紧凑列表——
 *   只列就绪项，含缩略图、当前编号（与提交发送序号同源）、文件名或图库名。
 *   上下键移动、Enter 确认、Esc 关闭保留字面 @、点击确认；浮层 portal 到
 *   body 并按光标矩形定位（上放不下改下方，双向夹取视口边距），滚动 /
   *  改尺寸即关，不遮挡、不裁切。无就绪参考或普通文本不弹层。
 * - 粘贴只取 `text/plain`（`execCommand('insertText')`，富文本与 HTML 载荷
 *   一律丢弃，无脚本注入面）；Ctrl/Cmd+Enter 交 `onSubmit`。
 * - 拖入（1221 拖入引用实施单）：内部拖放载荷（{@linkcode parsePromptDropPayload}
 *   校验）与 OS 图片文件优先于纯文本，经 `onDropReferences` 入库后按实际落点
 *   （`caretRangeFromPoint`，不可用时回退当前光标）插入与 @ 同款的原子标签
 *   （一次事务进原生撤销栈；读取中占位项显示「读取中」形态，裁决后由参考草
 *   稿投影就地刷新）；拒绝项无标签。绝对 URL 形状的 `text/plain`（作品 img
 *   默认拖拽的对象 URL、外部链接）不插入，绝不写进提示词；普通文字拖放不变。
 * - 标签内容更新走 DOM API（属性赋值 + `replaceChildren`），无 HTML 字符串
 *   拼接面；浮层与标签的可见文本全部来自词典。
 * @module
 */
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ClipboardEvent, type CompositionEvent, type DragEvent, type FocusEvent, type FormEvent, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { CreativePromptDropResult, CreativePromptDropSource, CreativePromptSegment } from './creative-store.ts'
import { isAbsoluteUrlShape, parsePromptDropPayload, PROMPT_REF_DROP_MIME } from './drop-source.ts'
import type { ReferenceItem } from './references.ts'
import type { RefTranslate } from './reference-locales.ts'
import css from './prompt-editor.module.css'

/** 浮层与视口的最小边距（协议固定的交互基线，非部署配置）。 */
const PICKER_VIEWPORT_MARGIN = 8
/** 浮层首选宽度（像素）；窄视口由夹取收敛到边距内。 */
const PICKER_WIDTH_PX = 280
/** 浮层列表的最大高度（像素；内部滚动，豁免「滚动即关」）。 */
const PICKER_MAX_HEIGHT_PX = 240

/** 浮层列表项投影（就绪参考的展示形态；编号为当前列表序）。 */
interface PickerEntry {
  readonly refKey: string
  /** 1 起展示编号（当前参考列表序；提交发送序号与此同源）。 */
  readonly index: number
  readonly thumbUrl: string | null
  /** 可见名称（本机文件名或图库作品名）。 */
  readonly name: string
  /** 无障碍名称（含序号语义的完整描述）。 */
  readonly ariaLabel: string
}

/** 浮层状态（触发矩形 + 条目 + 高亮下标；`null` 关闭）。 */
interface PickerState {
  readonly entries: readonly PickerEntry[]
  readonly activeIndex: number
  readonly trigger: Range
}

export interface PromptEditorProps {
  /** 参考单元 translate（标签、浮层与失效文案）。 */
  refT: RefTranslate
  /** 带标签的段落（编辑事实源；引用变化时整体重建）。 */
  segments: readonly CreativePromptSegment[]
  /** 有序参考草稿投影（编号、缩略图与失效判定源）。 */
  refItems: readonly ReferenceItem[]
  /** 键入 / 粘贴 / 标签插入后的段落回写（解析自 DOM）。 */
  onChange(segments: readonly CreativePromptSegment[]): void
  /**
   * 拖入来源的入库裁决（store 的 `addReferencesForPromptDrop`；缺省不启用拖
   * 入入库）：内部引用与 OS 图片文件在此入库，返回按输入顺序的稳定 key 与裁
   * 决后草稿投影，编辑器只给非空 key 插标签。
   */
  onDropReferences?: ((sources: readonly CreativePromptDropSource[]) => CreativePromptDropResult) | undefined
  /** Ctrl/Cmd+Enter 提交（浮层开启时先关层再提交）。 */
  onSubmit(): void
  /** 空态占位文案（locale-owned）。 */
  placeholder: string
  /** 表单字段 label 的元素 id（aria-labelledby 关联）。 */
  labelledById: string
  /** 编辑面元素 id（label htmlFor 与测试定位用；缺省自动生成）。 */
  editorId?: string | undefined
  /** 提示行的元素 id（aria-describedby 关联；缺省不关联）。 */
  describedById?: string | undefined
  /** 必填语义（aria-required）。 */
  required?: boolean | undefined
  /** 变化时聚焦并把光标移到末尾（回填草稿后的焦点引导；首挂载不抢焦点）。 */
  focusToken: number
}

/**
 * Render the prompt editor with inline reference tags and the @ picker.
 * See the module contract.
 * @param props - the controlled props documented on {@linkcode PromptEditorProps}.
 * @returns the editor region element.
 */
export function PromptEditor(props: PromptEditorProps): ReactNode {
  const { refT, segments, refItems, onChange, onSubmit, onDropReferences, placeholder, labelledById, editorId, describedById, required, focusToken } = props
  const editorRef = useRef<HTMLDivElement | null>(null)
  /** 最近一次写入 DOM 或解析回写的段落引用（同源比较，避免整树重渲染）。 */
  const syncedRef = useRef<readonly CreativePromptSegment[] | null>(null)
  /** 插入定位令牌源（实例内递增；一次确认一个唯一令牌，按它定位刚插入的标
   * 签，重复引用同 key 时不按 DOM 顺位猜测）。 */
  const insertTokenRef = useRef(0)
  const pickerLayerRef = useRef<HTMLUListElement | null>(null)
  const [picker, setPicker] = useState<PickerState | null>(null)
  const pickerRef = useRef<PickerState | null>(null)
  const [pickerPos, setPickerPos] = useState<{ readonly top: number; readonly left: number } | null>(null)
  const pickerPosRef = useRef<{ top: number; left: number } | null>(null)
  const firstFocus = useRef(true)
  const listboxId = useId()

  const closePicker = useCallback((): void => {
    pickerRef.current = null
    setPicker(null)
    setPickerPos(null)
  }, [])

  /** 解析当前 DOM 并回写（编辑与结构变更后的唯一回写入口）。原生撤销 / 重做
   * 重建的标签 span 携带插入时刻的旧内容：解析后一律按当前参考投影重同步
   * （指纹相同则零改动，不扰动光标）。拖入插入路径传入裁决后的草稿投影覆盖
   * （闭包投影尚不含刚入册的占位项，覆盖避免读取中标签闪现失效形态）。 */
  const emitFromDom = useCallback((projectionOverride?: readonly ReferenceItem[]): void => {
    const root = editorRef.current
    if (root === null) return
    const projection = projectionOverride ?? refItems
    const parsed = collectSegments(root)
    syncedRef.current = parsed
    root.setAttribute('data-empty', parsed.length === 0 ? 'true' : 'false')
    for (const span of Array.from(root.querySelectorAll<HTMLSpanElement>('[data-ref-tag]'))) {
      updateTagSpan(span, span.getAttribute('data-ref-tag') ?? '', projection, refT)
    }
    onChange(parsed)
  }, [onChange, refItems, refT])

  // -- DOM 构建 ----------------------------------------------------------------

  /** 按 props 段落整体重建编辑器内容（外部回填 / 清空路径；光标移到末尾）。 */
  const rebuildFrom = useCallback((next: readonly CreativePromptSegment[], items: readonly ReferenceItem[]): void => {
    const root = editorRef.current
    if (root === null) return
    const fragment = document.createDocumentFragment()
    for (const segment of next) {
      if (segment.kind === 'text') {
        fragment.appendChild(document.createTextNode(segment.text))
        continue
      }
      fragment.appendChild(buildTagSpan(segment.refKey, items, refT))
    }
    root.replaceChildren(fragment)
    root.setAttribute('data-empty', next.length === 0 ? 'true' : 'false')
    syncedRef.current = next
  }, [refT])

  // props 段落与 DOM 不同源（外部回填 / 清空）才重建；内部编辑回流的引用与
  // `syncedRef` 相同，光标与输入法合成不受扰。
  useLayoutEffect(() => {
    if (syncedRef.current === segments) return
    rebuildFrom(segments, refItems)
  }, [segments, refItems, rebuildFrom])

  // 参考草稿变化：就地更新既有标签的编号、缩略图与失效样式（不重建、不打断
  // 编辑），显示编号与提交发送序号同源同步。
  useEffect(() => {
    const root = editorRef.current
    if (root === null) return
    for (const span of Array.from(root.querySelectorAll<HTMLSpanElement>('[data-ref-tag]'))) {
      updateTagSpan(span, span.getAttribute('data-ref-tag') ?? '', refItems, refT)
    }
  }, [refItems, refT])

  // -- @ 触发与浮层 ------------------------------------------------------------

  /** 触发检测 + 浮层开合的统一入口（输入、合成落盘与光标移动共用）。 */
  const syncPickerWithCaret = useCallback((): void => {
    const root = editorRef.current
    if (root === null) return
    const trigger = findMentionTrigger(root)
    if (trigger === null) {
      if (pickerRef.current !== null) closePicker()
      return
    }
    const entries = pickerEntriesOf(refItems, refT)
    if (entries.length === 0) {
      if (pickerRef.current !== null) closePicker()
      return
    }
    const next: PickerState = { entries, activeIndex: pickerRef.current?.activeIndex ?? 0, trigger }
    pickerRef.current = next
    setPicker(next)
  }, [closePicker, refItems, refT])

  // 光标移动（点击 / 方向键）不经 input：浮层开启期间统一监听 selection 变化，
  // 触发失效（光标离开 @、@ 后出现字符）即关层。
  useEffect(() => {
    if (picker === null) return
    const onSelectionChange = (): void => { syncPickerWithCaret() }
    document.addEventListener('selectionchange', onSelectionChange)
    return () => { document.removeEventListener('selectionchange', onSelectionChange) }
  }, [picker, syncPickerWithCaret])

  // 任何容器滚动（表单卡、页面、窗口）或视口改尺寸都会让 fixed 浮层脱离光
  // 标锚点：直接关层（重开只需再键入 @）。浮层自身的列表滚动豁免。
  useEffect(() => {
    const onScroll = (event: Event): void => {
      const target = event.target
      if (target instanceof Node && pickerLayerRef.current?.contains(target) === true) return
      closePicker()
    }
    const onResize = (): void => { closePicker() }
    window.addEventListener('scroll', onScroll, true)
    window.addEventListener('resize', onResize)
    return () => {
      window.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('resize', onResize)
    }
  }, [closePicker])

  // 浮层挂载后按实际尺寸定位：首选光标上方，放不下改下方，双向夹取视口边距。
  useLayoutEffect(() => {
    if (picker === null) return
    const layer = pickerLayerRef.current
    const caretRect = caretAnchorRectOf(picker, editorRef.current)
    if (layer === null || caretRect === null) return
    const width = layer.offsetWidth || PICKER_WIDTH_PX
    const height = layer.offsetHeight
    const viewWidth = window.innerWidth
    const viewHeight = window.innerHeight
    const aboveTop = caretRect.top - height - 6
    const belowTop = caretRect.bottom + 6
    let top = aboveTop >= PICKER_VIEWPORT_MARGIN ? aboveTop : belowTop
    if (top + height > viewHeight - PICKER_VIEWPORT_MARGIN) top = viewHeight - height - PICKER_VIEWPORT_MARGIN
    if (top < PICKER_VIEWPORT_MARGIN) top = PICKER_VIEWPORT_MARGIN
    let left = caretRect.left
    if (left + width > viewWidth - PICKER_VIEWPORT_MARGIN) left = viewWidth - width - PICKER_VIEWPORT_MARGIN
    if (left < PICKER_VIEWPORT_MARGIN) left = PICKER_VIEWPORT_MARGIN
    const pos = { top: Math.round(top), left: Math.round(left) }
    pickerPosRef.current = pos
    setPickerPos(pos)
  }, [picker])

  // -- 编辑与结构事件 -----------------------------------------------------------

  const handleInput = useCallback((event: FormEvent<HTMLDivElement>): void => {
    emitFromDom()
    // 输入法合成中的过渡态不触发浮层（合成落盘由 compositionend 再检测），
    // 避免组合串错位弹出；关闭仍允许（触发位失效即时收敛）。
    if (event.nativeEvent instanceof InputEvent && event.nativeEvent.isComposing) return
    syncPickerWithCaret()
  }, [emitFromDom, syncPickerWithCaret])

  // 合成落盘后再检测（＠ 经输入法合成产生；合成中不弹层、不解析）。
  const handleCompositionEnd = useCallback((_event: CompositionEvent<HTMLDivElement>): void => {
    emitFromDom()
    syncPickerWithCaret()
  }, [emitFromDom, syncPickerWithCaret])

  const insertPlainText = useCallback((text: string): void => {
    const root = editorRef.current
    if (root === null || text === '') return
    root.focus()
    const selection = window.getSelection()
    let inserted = false
    if (selection !== null && selection.rangeCount > 0) {
      try {
        // 纯文本插入进浏览器撤销栈；富文本载荷不进入（防注入面）。
        inserted = document.execCommand('insertText', false, text)
      } catch {
        inserted = false
      }
    }
    if (!inserted && selection !== null && selection.rangeCount > 0) {
      const range = selection.getRangeAt(0)
      range.deleteContents()
      range.insertNode(document.createTextNode(text))
      range.collapse(false)
      selection.removeAllRanges()
      selection.addRange(range)
    }
    emitFromDom()
    syncPickerWithCaret()
  }, [emitFromDom, syncPickerWithCaret])

  const handlePaste = useCallback((event: ClipboardEvent<HTMLDivElement>): void => {
    // 只取纯文本：粘贴富文本 / HTML 一律丢弃（纯文本粘贴安全）。
    event.preventDefault()
    insertPlainText(event.clipboardData.getData('text/plain'))
  }, [insertPlainText])

  /**
   * 拖入参考标签的落点插入（1221 拖入引用实施单）：与 @ 确认同款的原子标签
   * 逐枚成型（多枚以空格分隔、一次事务），定位拖放落点光标（句中以实际落点
   * 为准；落点不可得回退当前光标，再回退末尾），走原生插入事务进撤销栈（宿
   * 主引入异常换行时撤销回滚改受控手术，同 @ 确认守卫），插入后光标紧随最
   * 后一枚标签可继续编辑。
   */
  const insertDroppedTags = useCallback((keys: readonly string[], items: readonly ReferenceItem[], clientX: number, clientY: number): void => {
    const root = editorRef.current
    const selection = window.getSelection()
    if (root === null || selection === null) return
    const entries: PickerEntry[] = []
    for (const key of keys) {
      const entry = droppedEntryOf(key, items, refT)
      if (entry !== null) entries.push(entry)
    }
    if (entries.length === 0) return
    const caret = dropCaretRangeOf(root, clientX, clientY)
    root.focus()
    const range = caret ?? collapsedCaretRangeOf(root, selection) ?? endRangeOf(root)
    const token = `ref-tag-insert-${String(++insertTokenRef.current)}`
    const html = entries.map((entry, position) => (position === 0 ? '' : ' ') + tagHtmlOf(entry, refT, token)).join('')
    const brBefore = root.querySelectorAll('br').length
    let inserted: HTMLSpanElement | null = null
    selection.removeAllRanges()
    selection.addRange(range)
    try {
      // 原生插入事务进浏览器撤销栈（Ctrl+Z 撤整批标签、重做恢复）；token 标
      // 注每一枚，取最后一枚放置后置光标。
      if (document.execCommand('insertHTML', false, html)) {
        const marks = root.querySelectorAll<HTMLSpanElement>(`[data-insert-token="${token}"]`)
        inserted = marks[marks.length - 1] ?? null
      }
    } catch {
      inserted = null
    }
    if (inserted !== null && root.querySelectorAll('br').length !== brBefore) {
      // 宿主在替换选区时引入了额外换行（会把换行注入发送文本）：撤销该事务
      // 回滚 DOM 后改走受控手术；回滚失败时保留现结果（不二次插入）。
      let undone = false
      try {
        undone = document.execCommand('undo', false)
      } catch {
        undone = false
      }
      if (undone) inserted = null
    }
    if (inserted === null) {
      // 受控 Range 手术：逐枚插入完整标签节点（空格分隔）——前后文字原样
      // 保留；此路径不进原生撤销栈（罕见降级）。
      range.deleteContents()
      const fragment = document.createDocumentFragment()
      const spans: HTMLSpanElement[] = []
      entries.forEach((entry, position) => {
        if (position > 0) fragment.appendChild(document.createTextNode(' '))
        const span = buildTagSpan(entry.refKey, items, refT)
        span.setAttribute('data-insert-token', token)
        spans.push(span)
        fragment.appendChild(span)
      })
      range.insertNode(fragment)
      inserted = spans[spans.length - 1] ?? null
    }
    if (inserted === null) return
    for (const mark of Array.from(root.querySelectorAll<HTMLSpanElement>('[data-insert-token]'))) {
      mark.removeAttribute('data-insert-token')
    }
    // 可靠后置光标：紧贴最后一枚标签之后，继续键入不进入标签内部。
    const after = document.createRange()
    after.setStartAfter(inserted)
    after.collapse(true)
    selection.removeAllRanges()
    selection.addRange(after)
  }, [refT])

  const handleDrop = useCallback((event: DragEvent<HTMLDivElement>): void => {
    // 拖入接管：内部引用与 OS 图片文件优先于纯文本（富文本与 HTML 载荷一律
    // 丢弃，无脚本注入面），经裁决入库后按落点插入参考标签——拒绝项无标签、
    // 不吞用户文字。其余按纯文本插入；绝对 URL 形状的 text/plain（未挂内部
    // 载荷的作品 img 默认拖拽的对象 URL、外部链接）绝不写进提示词。拖动既
    // 有标签不带上述载荷，落点无变化（标签不复制）。
    event.preventDefault()
    const root = editorRef.current
    const dataTransfer = event.dataTransfer
    if (root === null || dataTransfer === null) return
    const payload = parsePromptDropPayload(dataTransfer.getData(PROMPT_REF_DROP_MIME))
    const files = Array.from(dataTransfer.files ?? [])
    if (payload === null && files.length === 0) {
      const text = dataTransfer.getData('text/plain')
      if (text !== '' && !isAbsoluteUrlShape(text)) insertPlainText(text)
      return
    }
    if (onDropReferences === undefined) return
    const sources: readonly CreativePromptDropSource[] = payload !== null
      ? payload.refs
      : files.map(file => ({ kind: 'file' as const, file }))
    const result = onDropReferences(sources)
    const keys = result.keys.filter((key): key is string => key !== null)
    if (keys.length === 0) return
    insertDroppedTags(keys, result.items, event.clientX, event.clientY)
    // 段落回写按裁决后投影重同步（闭包投影尚不含新占位项）；@ 触发检测与文
    // 本插入共用同一收敛。
    emitFromDom(result.items)
    syncPickerWithCaret()
  }, [emitFromDom, insertDroppedTags, insertPlainText, onDropReferences, syncPickerWithCaret])

  const handleDragOver = useCallback((event: DragEvent<HTMLDivElement>): void => {
    // 允许 drop（onDrop 统一按纯文本处理）。
    event.preventDefault()
  }, [])

  const confirmEntry = useCallback((entryIndex: number): void => {
    const current = pickerRef.current
    const entry = current?.entries[entryIndex]
    const root = editorRef.current
    const selection = window.getSelection()
    if (current === null || entry === undefined || root === null || selection === null) {
      closePicker()
      return
    }
    root.focus()
    const trigger = current.trigger
    // 插入完整标签（类名 / 缩略图 / 编号一次成型）；唯一 token 用于插入后
    // 定位与光标后置——绝不按同 key 顺位猜测（重复引用场景）。
    const token = `ref-tag-insert-${String(++insertTokenRef.current)}`
    const html = tagHtmlOf(entry, refT, token)
    const brBefore = root.querySelectorAll('br').length
    let inserted: HTMLSpanElement | null = null
    selection.removeAllRanges()
    selection.addRange(trigger)
    try {
      // 原生插入事务进浏览器撤销栈（Ctrl+Z 撤整枚标签、重做恢复）。
      if (document.execCommand('insertHTML', false, html)) {
        inserted = root.querySelector<HTMLSpanElement>(`[data-insert-token="${token}"]`)
      }
    } catch {
      inserted = null
    }
    if (inserted !== null && root.querySelectorAll('br').length !== brBefore) {
      // 宿主在替换选区时引入了额外换行（会把换行注入发送文本）：撤销该事
      // 务回滚 DOM 后改走受控手术；回滚失败时保留现结果（不二次插入）。
      let undone = false
      try {
        undone = document.execCommand('undo', false)
      } catch {
        undone = false
      }
      if (undone) inserted = null
    }
    if (inserted === null) {
      // 受控 Range 手术：精确删除 @ 字符、插入完整标签节点——前后文字原样
      // 保留，不产生额外节点；此路径不进原生撤销栈（罕见降级）。
      trigger.deleteContents()
      const span = buildTagSpan(entry.refKey, refItems, refT)
      span.setAttribute('data-insert-token', token)
      trigger.insertNode(span)
      inserted = span
    }
    inserted.removeAttribute('data-insert-token')
    // 可靠后置光标：紧贴插入标签之后，继续键入不进入标签内部。
    const after = document.createRange()
    after.setStartAfter(inserted)
    after.collapse(true)
    selection.removeAllRanges()
    selection.addRange(after)
    closePicker()
    emitFromDom()
  }, [closePicker, emitFromDom, refItems, refT])

  const moveActive = useCallback((direction: -1 | 1): void => {
    const current = pickerRef.current
    if (current === undefined || current === null || current.entries.length === 0) return
    const count = current.entries.length
    const nextIndex = (current.activeIndex + direction + count) % count
    const next: PickerState = { ...current, activeIndex: nextIndex }
    pickerRef.current = next
    setPicker(next)
  }, [])

  const handleKeyDown = useCallback((event: KeyboardEvent<HTMLDivElement>): void => {
    // Ctrl/Cmd+Enter 与主按钮同口（输入法合成中不触发）；浮层开启时先关层。
    if ((event.ctrlKey || event.metaKey) && event.key === 'Enter' && !event.nativeEvent.isComposing) {
      event.preventDefault()
      closePicker()
      onSubmit()
      return
    }
    if (pickerRef.current === null) return
    // 输入法合成中的 Enter / 方向键是候选操作，不消费。
    if (event.nativeEvent.isComposing) return
    switch (event.key) {
      case 'ArrowDown':
        event.preventDefault()
        moveActive(1)
        return
      case 'ArrowUp':
        event.preventDefault()
        moveActive(-1)
        return
      case 'Enter':
        event.preventDefault()
        event.stopPropagation()
        confirmEntry(pickerRef.current.activeIndex)
        return
      case 'Escape':
        // Esc 只关浮层，@ 保留为字面文本；不阻断后续默认（无默认行为）。
        event.preventDefault()
        event.stopPropagation()
        closePicker()
        return
      case 'Tab':
        // 放行默认焦点移动，浮层随失焦 / 光标变化关闭。
        closePicker()
        return
      default:
        return
    }
  }, [closePicker, confirmEntry, moveActive, onSubmit])

  // 失焦关层：点击编辑器外（浮层内 mousedown 已 preventDefault 保焦点）。
  const handleBlur = useCallback((_event: FocusEvent<HTMLDivElement>): void => {
    // 延时到下一帧再核对焦点归属，避免与浮层点击确认竞态。
    window.setTimeout(() => {
      const root = editorRef.current
      const active = document.activeElement
      if (root !== null && active !== null && root.contains(active)) return
      closePicker()
    }, 0)
  }, [closePicker])

  // 回填草稿后聚焦并把光标移到末尾（首挂载不抢焦点）。
  useEffect(() => {
    if (firstFocus.current) {
      firstFocus.current = false
      return
    }
    const root = editorRef.current
    if (root === null) return
    root.focus()
    const selection = window.getSelection()
    if (selection === null) return
    const range = document.createRange()
    range.selectNodeContents(root)
    range.collapse(false)
    selection.removeAllRanges()
    selection.addRange(range)
  }, [focusToken])

  const handleMouseDown = useCallback((event: MouseEvent<HTMLUListElement>): void => {
    // 防止点击条目抢走编辑器焦点（insert 前需要光标与选区）。
    event.preventDefault()
  }, [])

  const current = picker
  const caretAnchor = caretAnchorRectOf(current, editorRef.current)
  const estimated = caretAnchor === null ? null : {
    top: caretAnchor.top - PICKER_MAX_HEIGHT_PX - 6,
    left: caretAnchor.left,
  }
  const pos = pickerPos ?? estimated
  const activeId = current === null ? undefined : `${listboxId}-opt-${String(current.activeIndex)}`

  return (
    <>
      <div className={css.shell} data-picker-open={current !== null || undefined}>
        <div
          id={editorId ?? `${listboxId}-editor`}
          ref={editorRef}
          className={css.editor}
          contentEditable
          suppressContentEditableWarning
          role='textbox'
          aria-multiline='true'
          aria-required={required || undefined}
          aria-labelledby={labelledById}
          aria-describedby={describedById}
          aria-haspopup='listbox'
          aria-controls={current !== null ? listboxId : undefined}
          aria-activedescendant={current === null ? undefined : activeId}
          aria-placeholder={placeholder}
          data-placeholder={placeholder}
          data-testid='prompt-editor'
          data-empty='true'
          spellCheck={false}
          onInput={handleInput}
          onCompositionEnd={handleCompositionEnd}
          onKeyDown={handleKeyDown}
          onPaste={handlePaste}
          onDrop={handleDrop}
          onDragOver={handleDragOver}
          onBlur={handleBlur}
        />
      </div>
      {current !== null && pos !== null && createPortal(
        <ul
          ref={pickerLayerRef}
          id={listboxId}
          role='listbox'
          aria-label={refT('ref.pickLabel')}
          className={css.picker}
          style={{
            top: `${String(pos.top)}px`,
            left: `${String(pos.left)}px`,
            // 首帧按估计位置渲染（不可见），量得实际尺寸后校正并显示。
            visibility: pickerPos === null ? 'hidden' : undefined,
          }}
          onMouseDown={handleMouseDown}
        >
          {current.entries.map((entry, entryIndex) => (
            <li
              key={entry.refKey}
              id={`${listboxId}-opt-${String(entryIndex)}`}
              role='option'
              aria-selected={entryIndex === current.activeIndex}
              aria-label={entry.ariaLabel}
              className={css.pickerItem}
              data-active={entryIndex === current.activeIndex || undefined}
              onClick={() => { confirmEntry(entryIndex) }}
            >
              {entry.thumbUrl !== null
                ? <img className={css.pickerThumb} src={entry.thumbUrl} alt='' draggable={false} />
                : <span className={css.pickerThumbPlaceholder} aria-hidden='true'>▨</span>}
              <span className={css.pickerBadge}>{refT('ref.tagLabel', { index: entry.index })}</span>
              <span className={css.pickerName}>{entry.name}</span>
            </li>
          ))}
        </ul>,
        document.body,
      )}
    </>
  )
}

// ---------------------------------------------------------------------------
// 纯 DOM 助手（组件生命周期之外；全部走 DOM API，无 HTML 拼接面）。
// ---------------------------------------------------------------------------

/** 参考项是否就绪（标签有效性的同一判定源）。 */
function isItemReady(item: ReferenceItem | undefined): item is ReferenceItem {
  return item !== undefined && item.phase === 'ready'
}

/**
 * 拖入 key 的插入条目：按裁决后投影取当前列表序（与提交发送序号同源）；读
 * 取中占位给占位字形与「读取中」文案（就绪后由参考投影就地刷新为缩略图 +
 * 编号）；不在册或失败项不给条目（拒绝路径不返回该 key）。
 * @param key - the admitted reference item key.
 * @param items - the post-admission draft projection.
 * @param t - the reference translate helper.
 * @returns the insert entry, or `null` when the key has no insertable item.
 */
function droppedEntryOf(key: string, items: readonly ReferenceItem[], t: RefTranslate): PickerEntry | null {
  const item = items.find(entry => entry.key === key)
  if (item === undefined) return null
  const index = items.indexOf(item) + 1
  if (item.phase === 'reading') {
    return { refKey: key, index, thumbUrl: null, name: '', ariaLabel: t('ref.reading') }
  }
  if (!isItemReady(item)) return null
  return {
    refKey: key,
    index,
    thumbUrl: item.previewUrl,
    name: item.kind === 'file' ? item.name : t('ref.galleryName'),
    ariaLabel: accessibleNameOf(item, index, t),
  }
}

/**
 * 拖放落点的光标 Range：`caretRangeFromPoint`（Chrome）或
 * `caretPositionFromPoint`（标准）取坐标处折叠光标；两者不可用（如 jsdom）
 * 或落点不在编辑器内返回 `null`，调用方回退当前光标或末尾。
 * @param root - the editor root element.
 * @param x - the drop viewport x.
 * @param y - the drop viewport y.
 * @returns the caret range at the drop point, or `null`.
 */
function dropCaretRangeOf(root: HTMLElement, x: number, y: number): Range | null {
  const doc = root.ownerDocument
  let range: Range | null = null
  const fromClientPoint = (doc as Document & { caretRangeFromPoint?: (x: number, y: number) => Range | null }).caretRangeFromPoint
  if (typeof fromClientPoint === 'function') {
    range = fromClientPoint.call(doc, x, y)
  } else if (typeof doc.caretPositionFromPoint === 'function') {
    const position = doc.caretPositionFromPoint(x, y)
    if (position !== null) {
      range = doc.createRange()
      range.setStart(position.offsetNode, position.offset)
      range.collapse(true)
    }
  }
  if (range !== null && root.contains(range.startContainer)) return range
  return null
}

/** 当前光标在编辑器内的折叠 Range；无选区、展开选区或光标不在编辑器内返回 `null`。 */
function collapsedCaretRangeOf(root: HTMLElement, selection: Selection): Range | null {
  if (selection.rangeCount === 0 || !selection.isCollapsed) return null
  const range = selection.getRangeAt(0)
  if (!root.contains(range.startContainer)) return null
  return range
}

/** 编辑器内容末尾的折叠 Range（空编辑器也可放置）。 */
function endRangeOf(root: HTMLElement): Range {
  const range = document.createRange()
  range.selectNodeContents(root)
  range.collapse(false)
  return range
}

/**
 * CSS module 类名收敛（命令式 DOM 需要非空字符串；缺名是资产管线的契约破
 * 坏，loud fail）。
 * @param name - the class export name.
 * @returns the generated class name.
 */
function classOf(name: keyof typeof css): string {
  const value = css[name]
  if (value === undefined) throw new Error(`missing css class: ${String(name)}`)
  return value
}

/**
 * 浮层定位的光标锚点矩形：触发 Range 的包围盒；宿主不提供（如测试环境的
 * jsdom 无布局）时回退编辑器根的包围盒。两者都不可得返回 `null`（定位守卫
 * 由调用方承担）。
 * @param picker - the open picker state, or `null`.
 * @param editor - the editor root element, or `null`.
 * @returns the caret anchor rect in viewport coordinates.
 */
function caretAnchorRectOf(picker: PickerState | null, editor: HTMLElement | null): { readonly top: number; readonly bottom: number; readonly left: number } | null {
  if (picker === null) return null
  const range = picker.trigger
  if (typeof range.getBoundingClientRect === 'function') {
    const rect = range.getBoundingClientRect()
    return { top: rect.top, bottom: rect.bottom, left: rect.left }
  }
  if (editor !== null) {
    const rect = editor.getBoundingClientRect()
    return { top: rect.top, bottom: rect.bottom, left: rect.left }
  }
  return null
}

/**
 * 就绪参考 → 浮层条目（编号为当前列表序——与提交发送序号同源；解析中 /
 * 失败项不列）。缩略图未加载给占位字形。
 * @param items - the current draft reference items.
 * @param t - the reference translate helper.
 * @returns the picker entries for ready items only.
 */
function pickerEntriesOf(items: readonly ReferenceItem[], t: RefTranslate): readonly PickerEntry[] {
  const entries: PickerEntry[] = []
  items.forEach((item, index) => {
    if (item.phase !== 'ready') return
    entries.push({
      refKey: item.key,
      index: index + 1,
      thumbUrl: item.previewUrl,
      name: item.kind === 'file' ? item.name : t('ref.galleryName'),
      ariaLabel: accessibleNameOf(item, index + 1, t),
    })
  })
  return entries
}

/** 条目 / 标签的无障碍名称（复用参考条既有键，含序号与名称语义）。 */
function accessibleNameOf(item: ReferenceItem, index: number, t: RefTranslate): string {
  return item.kind === 'file'
    ? t('ref.itemFile', { index, name: item.name })
    : t('ref.itemGallery', { index })
}

/**
 * 构建一个参考标签原子 span（`contenteditable=false`）：骨架只带稳定绑定
 * 键，可见内容由 {@linkcode updateTagSpan} 以 DOM API 填充。
 * @param refKey - the stable reference item key.
 * @param items - the current draft reference items.
 * @param t - the reference translate helper.
 * @returns the tag span element.
 */
function buildTagSpan(refKey: string, items: readonly ReferenceItem[], t: RefTranslate): HTMLSpanElement {
  const span = document.createElement('span')
  span.setAttribute('data-ref-tag', refKey)
  span.setAttribute('contenteditable', 'false')
  span.className = classOf('tag')
  updateTagSpan(span, refKey, items, t)
  return span
}

/**
 * 就地更新标签的编号、缩略图与失效形态（参考草稿变化、原生撤销 / 重做重建
 * 时不重建编辑器、不打断编辑）：有效项显示缩略图 + 『图片N』（N 为当前列表
 * 序）；失效项明示『已失效』、移除缩略图与编号（不指向任何图片、不复用旧
 * 缩略图 URL）。以期望形态指纹（data-synced）跳过已一致的标签——每次输入
 * 后的重同步对未变化标签零 DOM 改动，不扰动光标与缩略图。
 * @param span - the tag span to update in place.
 * @param refKey - the stable reference item key it binds to.
 * @param items - the current draft reference items.
 * @param t - the reference translate helper.
 */
function updateTagSpan(span: HTMLSpanElement, refKey: string, items: readonly ReferenceItem[], t: RefTranslate): void {
  const item = items.find(entry => entry.key === refKey)
  if (item !== undefined && item.phase === 'reading') {
    // 读取中占位形态（拖入路径的解析间隙）：占位字形 + 「读取中」，不标失效
    // ——提交由 refsReading 阻断，就绪后指纹变化自动刷新为缩略图 + 编号。
    if (span.dataset.synced === 'reading') return
    span.removeAttribute('data-stale')
    span.setAttribute('data-reading', 'true')
    span.setAttribute('role', 'img')
    span.setAttribute('aria-label', t('ref.reading'))
    span.replaceChildren()
    const glyph = document.createElement('span')
    glyph.className = classOf('tagGlyph')
    glyph.setAttribute('aria-hidden', 'true')
    glyph.textContent = '▨'
    span.appendChild(glyph)
    const label = document.createElement('span')
    label.className = classOf('tagText')
    label.textContent = t('ref.reading')
    span.appendChild(label)
    span.setAttribute('data-synced', 'reading')
    return
  }
  if (isItemReady(item)) {
    const index = items.indexOf(item) + 1
    const fingerprint = `live:${String(index)}:${item.previewUrl ?? ''}:${accessibleNameOf(item, index, t)}`
    if (span.dataset.synced === fingerprint) return
    span.removeAttribute('data-stale')
    span.removeAttribute('data-reading')
    span.setAttribute('role', 'img')
    span.setAttribute('aria-label', accessibleNameOf(item, index, t))
    span.replaceChildren()
    if (item.previewUrl !== null) {
      const thumb = document.createElement('img')
      thumb.className = classOf('tagThumb')
      thumb.src = item.previewUrl
      thumb.alt = ''
      thumb.draggable = false
      span.appendChild(thumb)
    } else {
      const glyph = document.createElement('span')
      glyph.className = classOf('tagGlyph')
      glyph.setAttribute('aria-hidden', 'true')
      glyph.textContent = '▨'
      span.appendChild(glyph)
    }
    const label = document.createElement('span')
    label.className = classOf('tagText')
    label.textContent = t('ref.tagLabel', { index })
    span.appendChild(label)
    span.setAttribute('data-synced', fingerprint)
    return
  }
  if (span.dataset.synced === 'stale') return
  span.setAttribute('data-stale', 'true')
  span.removeAttribute('data-reading')
  span.setAttribute('role', 'img')
  span.setAttribute('aria-label', t('ref.tagStaleAria'))
  span.replaceChildren()
  const glyph = document.createElement('span')
  glyph.className = classOf('tagGlyph')
  glyph.setAttribute('aria-hidden', 'true')
  glyph.textContent = '!'
  span.appendChild(glyph)
  const label = document.createElement('span')
  label.className = classOf('tagText')
  label.textContent = t('ref.tagStale')
  span.appendChild(label)
  span.setAttribute('data-synced', 'stale')
}

/** HTML 文本转义（属性值与文本节点共用；防标签 HTML 拼接注入）。 */
function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/gu, char =>
    char === '&' ? '&amp;'
    : char === '<' ? '&lt;'
    : char === '>' ? '&gt;'
    : char === '"' ? '&quot;'
    : '&#39;')
}

/**
 * 构建一枚完整标签的 HTML（类名 / 稳定绑定 key / 定位令牌 / 缩略图或占位字
 * 形 / 编号文本 / aria 名称一次成型，全部值转义）：供原生插入事务一次替换
 * 触发字符，消除空骨架的宿主重排与内容补齐窗口。
 * @param entry - the picker entry being inserted.
 * @param t - the reference translate helper.
 * @param token - the unique insertion token.
 * @returns the complete tag HTML.
 */
function tagHtmlOf(entry: PickerEntry, t: RefTranslate, token: string): string {
  const thumb = entry.thumbUrl !== null
    ? `<img class="${escapeHtml(classOf('tagThumb'))}" src="${escapeHtml(entry.thumbUrl)}" alt="" draggable="false">`
    : `<span class="${escapeHtml(classOf('tagGlyph'))}" aria-hidden="true">▨</span>`
  return `<span class="${escapeHtml(classOf('tag'))}" data-ref-tag="${escapeHtml(entry.refKey)}" data-insert-token="${escapeHtml(token)}" contenteditable="false" role="img" aria-label="${escapeHtml(entry.ariaLabel)}">${thumb}<span class="${escapeHtml(classOf('tagText'))}">${escapeHtml(t('ref.tagLabel', { index: entry.index }))}</span></span>`
}

/**
 * 解析编辑器 DOM → 段落：文本节点原样、`<br>` 与块级边界转换行、参考标签
 * 按绑定 key 收集；未知元素当透明容器递归（防富文本残留语义）。相邻文本
 * 合并为单一段；无内容返回空数组。
 * @param root - the editor root element.
 * @returns the parsed prompt segments.
 */
function collectSegments(root: HTMLElement): readonly CreativePromptSegment[] {
  const segments: CreativePromptSegment[] = []
  let pendingText = ''
  let produced = false
  const flush = (): void => {
    if (pendingText === '') return
    segments.push({ kind: 'text', text: pendingText })
    pendingText = ''
  }
  const visit = (node: Node): void => {
    if (node.nodeType === Node.TEXT_NODE) {
      pendingText += node.textContent ?? ''
      if (pendingText !== '') produced = true
      return
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return
    const el = node as Element
    if (el instanceof HTMLBRElement) {
      pendingText += '\n'
      produced = true
      return
    }
    const tagKey = el.getAttribute('data-ref-tag')
    if (tagKey !== null) {
      flush()
      produced = true
      segments.push({ kind: 'refTag', refKey: tagKey })
      return
    }
    // 块级容器边界转一次换行（Chrome 回车产物）；首块前不加。图片等替换
    // 元素不是文本内容，忽略。
    if (el instanceof HTMLDivElement || el instanceof HTMLParagraphElement) {
      if (produced) {
        pendingText += '\n'
        produced = false
      }
    }
    if (el instanceof HTMLImageElement) return
    for (const child of Array.from(el.childNodes)) visit(child)
  }
  for (const child of Array.from(root.childNodes)) visit(child)
  flush()
  // Chrome 清空 contenteditable 后常残留单个占位 `<br>`：拍平为孤立的 `\n`，
  // 视为空态（占位符回归、不把换行注入发送文本）。
  if (segments.length === 1) {
    const only = segments[0]
    if (only !== undefined && only.kind === 'text' && only.text === '\n') return []
  }
  return segments
}

/**
 * 检测光标前紧邻的 @ 触发字符：光标折叠于编辑器内，前一字符是 `@` / 全角
 * `＠`，且再前一个字符不是字母数字（邮箱形态不触发；`保留@背景` 这类词中
 * 位置允许触发，光标移动 / 打字离开 @ 即自然失效关层）。光标在元素边界
 * （如紧邻标签后）时取前一个子节点的文本末尾。返回 @ 字符的 Range（浮层
 * 定位与插入时替换选区共用），无触发返回 `null`。
 * @param root - the editor root element.
 * @returns the trigger range covering the @ character, or `null`.
 */
function findMentionTrigger(root: HTMLElement): Range | null {
  const selection = window.getSelection()
  if (selection === null || selection.rangeCount === 0 || !selection.isCollapsed) return null
  const anchor = selection.anchorNode
  if (anchor === null || !root.contains(anchor)) return null
  let textNode: Text | null = null
  let offset = selection.anchorOffset
  if (anchor.nodeType === Node.TEXT_NODE) {
    textNode = anchor as Text
  } else if (anchor.nodeType === Node.ELEMENT_NODE) {
    const previous = anchor.childNodes[offset - 1] ?? null
    if (previous === null || previous.nodeType !== Node.TEXT_NODE) return null
    textNode = previous as Text
    offset = textNode.length
  } else {
    return null
  }
  const text = textNode.data
  if (offset === 0 || offset > text.length) return null
  const char = text[offset - 1]
  if (char !== '@' && char !== '＠') return null
  if (offset >= 2 && /[A-Za-z0-9]/u.test(text[offset - 2] ?? '')) return null
  const range = document.createRange()
  range.setStart(textNode, offset - 1)
  range.setEnd(textNode, offset)
  return range
}
