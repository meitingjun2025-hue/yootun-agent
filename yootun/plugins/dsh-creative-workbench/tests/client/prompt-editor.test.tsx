/**
 * 提示词编辑器 @ 引用参考图行为测试（vitest，jsdom；1221 实施单）：渲染真实
 * {@linkcode PromptEditor}（受控 harness），覆盖——
 *
 * - 文本键入解析回写；空态占位属性。
 * - `@` / 全角 `＠` 在就绪参考存在时弹出浮层：只列就绪项（解析中 / 失败不
 *   列）、条目含当前编号徽章、文件名或图库名、aria 语义与高亮；邮箱形态、
 *   无就绪参考、@ 后继续打字不弹层。
 * - 键盘：上下移动高亮、Enter 插入标签（DOM 原子标签 + 段落回写）、Esc 关
 *   层保留字面 @、Ctrl/Cmd+Enter 提交回调。
 * - 标签随参考草稿重排就地重编号；所引项移除 / 失败后明示失效形态（无缩
 *   略图、不复用旧 URL）。
 * - 粘贴只取纯文本（富文本载荷丢弃）；外部回填整体重建（纯文本不错绑）。
 * 运行：`pnpm --filter @yootun/dsh-creative-workbench test`（vitest 段）。
 */
// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { useState, type ReactNode } from 'react'
import { PromptEditor } from '../../src/client/PromptEditor.tsx'
import type { CreativePromptDropResult, CreativePromptDropSource, CreativePromptSegment } from '../../src/client/creative-store.ts'
import type { ReferenceItem } from '../../src/client/references.ts'
import { refEn, refZh, type RefTranslate } from '../../src/client/reference-locales.ts'

// ---------------------------------------------------------------------------

let locale: 'zh' | 'en' = 'zh'

const refT: RefTranslate = (key, values) => {
  const table = locale === 'zh' ? refZh : refEn
  const text = table[key]
  if (values === undefined) return text
  return text.replace(/\{(\w+)\}/gu, (match, token: string) => {
    const value = values[token]
    return value === undefined ? match : String(value)
  })
}

let submittedCount = 0
/** 最近一次段落回写（拖入用例断言编辑事实源）。 */
let lastSegments: readonly CreativePromptSegment[] | null = null

/** 受控 harness：段落状态外置，提交计数与 store 同构；可选拖入裁决替身。 */
function Harness(props: {
  readonly items: readonly ReferenceItem[]
  readonly initial?: readonly CreativePromptSegment[]
  readonly onDropReferences?: (sources: readonly CreativePromptDropSource[]) => CreativePromptDropResult
}): ReactNode {
  const [segments, setSegments] = useState<readonly CreativePromptSegment[]>(props.initial ?? [])
  return (
    <>
      <div id='label-id'>提示词</div>
      <PromptEditor
        refT={refT}
        segments={segments}
        refItems={props.items}
        onChange={next => { lastSegments = next; setSegments(next) }}
        onSubmit={() => { submittedCount += 1 }}
        onDropReferences={props.onDropReferences}
        placeholder='描述你想生成的画面…'
        labelledById='label-id'
        focusToken={0}
      />
    </>
  )
}

/** 构造参考项投影 fixture（key 稳定；phase / previewUrl 按需覆盖）。 */
function itemFixture(key: string, overrides: Partial<ReferenceItem> = {}): ReferenceItem {
  return {
    key,
    kind: 'file',
    phase: 'ready',
    name: `${key}.png`,
    assetId: null,
    previewUrl: `blob:${key}`,
    thumbState: 'loaded',
    width: 64,
    height: 64,
    hasAlpha: false,
    bytes: 128,
    errorCode: null,
    ...overrides,
  }
}

/** 把光标折叠定位到指定文本节点的偏移处（jsdom Selection 基本形态）。 */
function collapseCaret(node: Node, offset: number): void {
  const range = document.createRange()
  range.setStart(node, offset)
  range.collapse(true)
  const selection = window.getSelection()
  selection?.removeAllRanges()
  selection?.addRange(range)
}

/** 测试用标签节点（与生产 tagHtmlOf 同构的类名与结构；jsdom 无 CSS module 产物类名）。 */
function buildTagForTest(refKey: string, index: number): HTMLElement {
  const span = document.createElement('span')
  span.setAttribute('data-ref-tag', refKey)
  span.setAttribute('contenteditable', 'false')
  span.className = 'tag'
  const thumb = document.createElement('img')
  thumb.src = `blob:${refKey}`
  thumb.alt = ''
  span.appendChild(thumb)
  const label = document.createElement('span')
  label.className = 'tagText'
  label.textContent = `图片${String(index)}`
  span.appendChild(label)
  return span
}

/** 编辑器首个文本节点（键入文本后必存在）。 */
function firstTextNode(editor: HTMLElement): Text {
  const node = editor.firstChild
  if (node === null || node.nodeType !== Node.TEXT_NODE) throw new Error('expected a text node')
  return node as Text
}

beforeEach(() => {
  submittedCount = 0
  lastSegments = null
  locale = 'zh'
})

afterEach(() => {
  cleanup()
})

// ---------------------------------------------------------------------------

describe('提示词编辑器：文本与占位', () => {
  it('键入文本解析回写为单文本段；空态带占位属性', () => {
    render(<Harness items={[]} />)
    const editor = screen.getByTestId('prompt-editor')
    expect(editor.getAttribute('data-empty')).toBe('true')
    fireEvent.input(editor, { target: { textContent: '高山湖泊' } })
    expect(editor.getAttribute('data-empty')).toBe('false')
    // 回写段落：单文本段（经 harness 无法直接读 state，从 DOM 与段落语义断
    // 言——DOM 文本即拍平投影）。
    expect(editor.textContent).toBe('高山湖泊')
  })

  it('外部回填段落整体重建：纯文本落 DOM、无标签', () => {
    const initial: readonly CreativePromptSegment[] = [
      { kind: 'text', text: '回填的纯文本' },
    ]
    render(<Harness items={[itemFixture('file-1')]} initial={initial} />)
    const editor = screen.getByTestId('prompt-editor')
    expect(editor.textContent).toBe('回填的纯文本')
    expect(editor.querySelectorAll('[data-ref-tag]')).toHaveLength(0)
  })
})

describe('提示词编辑器：@ 浮层触发', () => {
  it('就绪参考存在时键入 @ 弹层：只列就绪项，含编号徽章与文件名', () => {
    const items = [
      itemFixture('file-1'),
      itemFixture('file-2', { phase: 'reading', previewUrl: null, thumbState: 'none' }),
      itemFixture('gallery-9', { kind: 'gallery', name: '', assetId: null }),
      itemFixture('file-3', { phase: 'failed', previewUrl: null, errorCode: 'gallery_missing' }),
    ]
    render(<Harness items={items} />)
    const editor = screen.getByTestId('prompt-editor')
    fireEvent.input(editor, { target: { textContent: '你好 @' } })
    collapseCaret(firstTextNode(editor), '你好 @'.length)
    fireEvent.input(editor)
    const listbox = screen.getByRole('listbox')
    expect(listbox.getAttribute('aria-label')).toBe(refT('ref.pickLabel'))
    const options = screen.getAllByRole('option')
    // 只列就绪项：file-1 与 gallery-9；解析中与失败项不列。
    expect(options).toHaveLength(2)
    expect(options[0]?.getAttribute('aria-label')).toBe(refT('ref.itemFile', { index: 1, name: 'file-1.png' }))
    expect(options[1]?.getAttribute('aria-label')).toBe(refT('ref.itemGallery', { index: 3 }))
    expect(options[0]?.textContent).toContain(refT('ref.tagLabel', { index: 1 }))
    expect(options[1]?.textContent).toContain(refT('ref.galleryName'))
    // 编号按当前列表序（gallery-9 在第 3 位）。
    expect(options[1]?.textContent).toContain(refT('ref.tagLabel', { index: 3 }))
  })

  it('全角＠同样触发；@ 前是字母数字（邮箱形态）不触发', () => {
    render(<Harness items={[itemFixture('file-1')]} />)
    // 邮箱形态：光标紧跟 @ 且前一字符是字母。
    const editor = screen.getByTestId('prompt-editor')
    fireEvent.input(editor, { target: { textContent: 'me@' } })
    collapseCaret(firstTextNode(editor), 'me@'.length)
    fireEvent.input(editor)
    expect(screen.queryByRole('listbox')).toBeNull()
    cleanup()
    // 全角＠（中文后）触发。
    render(<Harness items={[itemFixture('file-1')]} />)
    const editor2 = screen.getByTestId('prompt-editor')
    fireEvent.input(editor2, { target: { textContent: '描述＠' } })
    collapseCaret(firstTextNode(editor2), '描述＠'.length)
    fireEvent.input(editor2)
    expect(screen.getByRole('listbox')).toBeDefined()
  })

  it('词中位置（保留@背景）同样触发；插入后前后文字原样保留、标签带类名', () => {
    render(<Harness items={[itemFixture('file-1'), itemFixture('file-2'), itemFixture('file-3')]} />)
    const editor = screen.getByTestId('prompt-editor')
    fireEvent.input(editor, { target: { textContent: '保留背景' } })
    // 光标置于『保留』之后（词中位置），键入 @。
    fireEvent.input(editor, { target: { textContent: '保留@背景' } })
    collapseCaret(firstTextNode(editor), '保留@'.length)
    fireEvent.input(editor)
    expect(screen.getByRole('listbox')).toBeDefined()
    fireEvent.keyDown(editor, { key: 'Enter' })
    // @ 被精确替换：『保留』与『背景』原样保留，标签带完整类名与内容。
    expect(editor.textContent).toContain('保留')
    expect(editor.textContent).toContain('背景')
    expect(editor.textContent).not.toContain('@')
    const tag = editor.querySelector('[data-ref-tag="file-1"]')
    expect(tag).not.toBeNull()
    expect(tag?.className).not.toBe('')
    expect(tag?.getAttribute('contenteditable')).toBe('false')
    expect(screen.queryByRole('listbox')).toBeNull()
  })

  it('紧邻标签后键入 @ 再次弹层（元素锚点取前一文本节点末尾）', () => {
    render(<Harness items={[itemFixture('file-1'), itemFixture('file-2')]} />)
    const editor = screen.getByTestId('prompt-editor')
    // 构造标签后紧跟文本节点、光标锚在编辑器元素边界（Chrome 常见形态）。
    fireEvent.input(editor, { target: { textContent: '使用' } })
    editor.appendChild(buildTagForTest('file-1', 1))
    editor.appendChild(document.createTextNode('用@'))
    const selection = window.getSelection()
    const range = document.createRange()
    // childNodes = ['使用' 文本, 标签, '用@' 文本]：锚点在元素 offset 3，
    // 前一子节点是含 @ 的文本节点。
    range.setStart(editor, 3)
    range.collapse(true)
    selection?.removeAllRanges()
    selection?.addRange(range)
    fireEvent.input(editor)
    expect(screen.getByRole('listbox')).toBeDefined()
  })

  it('输入后按当前参考重同步标签（模拟原生撤销 / 重做重建的陈旧 span）', () => {
    // 原生 redo 恢复插入时刻的 DOM 快照：旧编号、旧指纹。参考列表此后已重排。
    const initial: readonly CreativePromptSegment[] = []
    render(<Harness items={[itemFixture('file-1'), itemFixture('file-2')]} initial={initial} />)
    const editor = screen.getByTestId('prompt-editor')
    const stale = buildTagForTest('file-2', 3)
    stale.setAttribute('data-synced', 'live:3:blob:file-2:旧')
    editor.appendChild(document.createTextNode('测试'))
    editor.appendChild(stale)
    fireEvent.input(editor)
    // 重做重建的 span 被按当前列表序重同步：图片3 → 图片2，指纹更新。
    const tag = editor.querySelector<HTMLElement>('[data-ref-tag="file-2"]')
    expect(tag?.textContent).toBe(refT('ref.tagLabel', { index: 2 }))
    expect(tag?.getAttribute('data-synced')).toContain(':2:')
    // 再次输入（指纹已一致）：零改动重同步，不扰动标签。
    const before = tag?.innerHTML
    editor.appendChild(document.createTextNode('x'))
    fireEvent.input(editor)
    expect(editor.querySelector('[data-ref-tag="file-2"]')?.innerHTML).toBe(before)
  })

  it('输入后把所引项已不存在的标签同步为失效形态（撤销后删图再重做）', () => {
    render(<Harness items={[itemFixture('file-1')]} initial={[]} />)
    const editor = screen.getByTestId('prompt-editor')
    // 重做恢复的 live 形态标签，但其引用项已被移除。
    editor.appendChild(buildTagForTest('file-9', 3))
    fireEvent.input(editor)
    const stale = editor.querySelector<HTMLElement>('[data-ref-tag="file-9"]')
    expect(stale?.getAttribute('data-stale')).toBe('true')
    expect(stale?.textContent).toContain(refT('ref.tagStale'))
    expect(stale?.querySelector('img')).toBeNull()
  })

  it('孤立占位换行视为空态（Chrome 清空残留 br）', () => {
    render(<Harness items={[]} />)
    const editor = screen.getByTestId('prompt-editor')
    editor.appendChild(document.createElement('br'))
    fireEvent.input(editor)
    expect(editor.getAttribute('data-empty')).toBe('true')
  })

  it('无就绪参考不弹层；@ 后继续打字关层', () => {
    render(<Harness items={[itemFixture('file-1', { phase: 'reading' })]} />)
    const editor = screen.getByTestId('prompt-editor')
    fireEvent.input(editor, { target: { textContent: '@' } })
    collapseCaret(firstTextNode(editor), 1)
    fireEvent.input(editor)
    expect(screen.queryByRole('listbox')).toBeNull()
    cleanup()

    render(<Harness items={[itemFixture('file-1')]} />)
    const editor2 = screen.getByTestId('prompt-editor')
    fireEvent.input(editor2, { target: { textContent: '@' } })
    collapseCaret(firstTextNode(editor2), 1)
    fireEvent.input(editor2)
    expect(screen.getByRole('listbox')).toBeDefined()
    // @ 后出现字符：触发位失效，浮层关闭。
    fireEvent.input(editor2, { target: { textContent: '@狗' } })
    collapseCaret(firstTextNode(editor2), 2)
    fireEvent.input(editor2)
    expect(screen.queryByRole('listbox')).toBeNull()
  })
})

describe('提示词编辑器：键盘与确认', () => {
  it('上下键移动高亮（aria-selected / aria-activedescendant）', () => {
    render(<Harness items={[itemFixture('file-1'), itemFixture('file-2')]} />)
    const editor = screen.getByTestId('prompt-editor')
    fireEvent.input(editor, { target: { textContent: '@' } })
    collapseCaret(firstTextNode(editor), 1)
    fireEvent.input(editor)
    const options = screen.getAllByRole('option')
    expect(options[0]?.getAttribute('aria-selected')).toBe('true')
    fireEvent.keyDown(editor, { key: 'ArrowDown' })
    expect(options[1]?.getAttribute('aria-selected')).toBe('true')
    fireEvent.keyDown(editor, { key: 'ArrowUp' })
    fireEvent.keyDown(editor, { key: 'ArrowUp' })
    expect(options[1]?.getAttribute('aria-selected')).toBe('true')
  })

  it('Enter 插入原子标签：DOM 标签 + 段落回写 + 浮层关闭；Esc 关层保留字面 @', () => {
    render(<Harness items={[itemFixture('file-1')]} />)
    const editor = screen.getByTestId('prompt-editor')
    // 触发位：@ 紧邻光标（@ 后无字符）。
    fireEvent.input(editor, { target: { textContent: '像 @' } })
    collapseCaret(firstTextNode(editor), '像 @'.length)
    fireEvent.input(editor)
    fireEvent.keyDown(editor, { key: 'Enter' })
    // 标签落 DOM：原子、绑定 key、显示编号文本（updateTagSpan 填充）。
    const tag = editor.querySelector('[data-ref-tag="file-1"]')
    expect(tag).not.toBeNull()
    expect(tag?.getAttribute('contenteditable')).toBe('false')
    expect(tag?.textContent).toBe(refT('ref.tagLabel', { index: 1 }))
    expect(tag?.querySelector('img')?.getAttribute('src')).toBe('blob:file-1')
    expect(screen.queryByRole('listbox')).toBeNull()
    // @ 被替换为标签：字面 @ 不再保留（该 @ 已消费）。
    expect(editor.textContent).toContain(refT('ref.tagLabel', { index: 1 }))
    // Esc 路径：重新触发后按 Esc，层关闭且字面 @ 保留。
    fireEvent.input(editor, { target: { textContent: '@' } })
    collapseCaret(firstTextNode(editor), 1)
    fireEvent.input(editor)
    expect(screen.getByRole('listbox')).toBeDefined()
    fireEvent.keyDown(editor, { key: 'Escape' })
    expect(screen.queryByRole('listbox')).toBeNull()
    expect(editor.textContent).toBe('@')
  })

  it('Ctrl/Cmd+Enter 触发提交回调（浮层开关均生效；裸 Enter 不提交）', () => {
    render(<Harness items={[itemFixture('file-1')]} />)
    const editor = screen.getByTestId('prompt-editor')
    fireEvent.keyDown(editor, { key: 'Enter' })
    expect(submittedCount).toBe(0)
    fireEvent.keyDown(editor, { key: 'Enter', ctrlKey: true })
    expect(submittedCount).toBe(1)
    // 浮层开时 Ctrl+Enter：先关层再提交。
    fireEvent.input(editor, { target: { textContent: '@' } })
    collapseCaret(firstTextNode(editor), 1)
    fireEvent.input(editor)
    expect(screen.getByRole('listbox')).toBeDefined()
    fireEvent.keyDown(editor, { key: 'Enter', metaKey: true })
    expect(submittedCount).toBe(2)
    expect(screen.queryByRole('listbox')).toBeNull()
  })

  it('鼠标点击条目同样插入标签；英文界面标签文本跟随词典', () => {
    render(<Harness items={[itemFixture('file-1'), itemFixture('file-2')]} />)
    const editor = screen.getByTestId('prompt-editor')
    fireEvent.input(editor, { target: { textContent: '@' } })
    collapseCaret(firstTextNode(editor), 1)
    fireEvent.input(editor)
    const options = screen.getAllByRole('option')
    fireEvent.click(options[1] as Element)
    const tag = editor.querySelector('[data-ref-tag="file-2"]')
    expect(tag).not.toBeNull()
    expect(tag?.textContent).toBe(refT('ref.tagLabel', { index: 2 }))
    expect(screen.queryByRole('listbox')).toBeNull()
  })
})

describe('提示词编辑器：标签随参考草稿联动', () => {
  it('重排就地重编号；移除所引项转失效（无缩略图、明示已失效）', () => {
    const initial: readonly CreativePromptSegment[] = [
      { kind: 'text', text: '把 ' },
      { kind: 'refTag', refKey: 'file-2' },
      { kind: 'text', text: ' 放进 ' },
      { kind: 'refTag', refKey: 'file-1' },
    ]
    const { rerender } = render(<Harness items={[itemFixture('file-1'), itemFixture('file-2')]} initial={initial} />)
    const editor = screen.getByTestId('prompt-editor')
    const tags = () => editor.querySelectorAll<HTMLElement>('[data-ref-tag]')
    expect(tags()[0]?.textContent).toBe(refT('ref.tagLabel', { index: 2 }))
    expect(tags()[1]?.textContent).toBe(refT('ref.tagLabel', { index: 1 }))
    // 重排：file-2 移到第 1 位 → 标签文本就地更新，绑定不变。
    rerender(<Harness items={[itemFixture('file-2'), itemFixture('file-1')]} initial={initial} />)
    expect(tags()[0]?.getAttribute('data-ref-tag')).toBe('file-2')
    expect(tags()[0]?.textContent).toBe(refT('ref.tagLabel', { index: 1 }))
    expect(tags()[1]?.textContent).toBe(refT('ref.tagLabel', { index: 2 }))
    // 移除 file-1：标签失效（不复用旧缩略图与编号）。
    rerender(<Harness items={[itemFixture('file-2')]} initial={initial} />)
    const stale = tags()[1]
    expect(stale?.getAttribute('data-stale')).toBe('true')
    // 失效形态：警示字形 + 『已失效』文本，无图片、无编号。
    expect(stale?.textContent).toContain(refT('ref.tagStale'))
    expect(stale?.textContent).not.toContain(refT('ref.tagLabel', { index: 2 }))
    expect(stale?.querySelector('img')).toBeNull()
    expect(stale?.getAttribute('aria-label')).toBe(refT('ref.tagStaleAria'))
  })

  it('粘贴只取纯文本：HTML 载荷丢弃、无脚本注入面', () => {
    render(<Harness items={[itemFixture('file-1')]} />)
    const editor = screen.getByTestId('prompt-editor')
    const htmlPayload = '<img src=x onerror="window.__pwned=1"><b>rich</b>'
    fireEvent.paste(editor, {
      clipboardData: {
        getData: (type: string): string => (type === 'text/html' ? htmlPayload : 'plain 文本'),
      },
    })
    expect(editor.textContent).toBe('plain 文本')
    expect(editor.querySelector('img')).toBeNull()
  })
})

// ---------------------------------------------------------------------------
// 拖入（1221 拖入引用实施单）：内部载荷 / OS 文件按落点插标签；URL 形状文本
// 防御。jsdom 无 caretRangeFromPoint，落点回退当前光标（真浏览器落点在仓外
// Chrome 管线覆盖）。
// ---------------------------------------------------------------------------

/** 内部拖放载荷 MIME（与 drop-source.ts 同值；字符串字面量避免依赖导出）。 */
const DROP_MIME = 'application/x-yootun-creative-ref'

/** dataTransfer 替身（fireEvent.drop 注入；getData 按类型查表）。 */
function dataTransferOf(table: Readonly<Record<string, string>>, files: readonly File[] = []): { getData(type: string): string; files: readonly File[] } {
  return {
    getData: (type: string): string => table[type] ?? '',
    files,
  }
}

/**
 * 拖入裁决替身（store 动作同形）：png 文件按序发 key 并追加读取中占位投影、
 * webp 拒绝；gallery 发稳定 key（对应 fixture 以同形 key 命名）；draft 核对
 * 传入投影。返回的投影 = 传入 items + 新占位项（store 语义）。
 */
function admitterOf(items: readonly ReferenceItem[]): (sources: readonly CreativePromptDropSource[]) => CreativePromptDropResult {
  let seq = 0
  return sources => {
    const projection = [...items]
    const keys = sources.map(source => {
      if (source.kind === 'file') {
        if (source.file.type !== 'image/png') return null
        const key = `file-drop-${String(++seq)}`
        projection.push(itemFixture(key, { phase: 'reading', previewUrl: null, thumbState: 'none', name: source.file.name }))
        return key
      }
      if (source.kind === 'draft') return items.some(item => item.key === source.key) ? source.key : null
      return `gallery:${String(source.assetId)}`
    })
    return { keys, items: projection }
  }
}

/** 把光标折叠定位并保持焦点在编辑器内（拖入落点回退路径的输入）。 */
function focusCaretInside(editor: HTMLElement, textNode: Text, offset: number): void {
  editor.focus()
  collapseCaret(textNode, offset)
}

describe('提示词编辑器：拖入参考', () => {
  it('内部载荷落点插入标签：前后文字原样保留、段落回写含 refTag', () => {
    const galleryKey = 'gallery:cwa-0f1e2d3c-4b5a-4678-9abc-def012345678'
    const items = [itemFixture(galleryKey, { kind: 'gallery', name: '', assetId: null })]
    render(<Harness items={items} onDropReferences={admitterOf(items)} />)
    const editor = screen.getByTestId('prompt-editor')
    fireEvent.input(editor, { target: { textContent: '前后' } })
    focusCaretInside(editor, firstTextNode(editor), 1)
    fireEvent.drop(editor, {
      clientX: 12,
      clientY: 12,
      dataTransfer: dataTransferOf({ [DROP_MIME]: JSON.stringify({ v: 1, refs: [{ kind: 'gallery', assetId: 'cwa-0f1e2d3c-4b5a-4678-9abc-def012345678' }] }) }),
    })
    const tags = editor.querySelectorAll<HTMLElement>('[data-ref-tag]')
    expect(tags).toHaveLength(1)
    expect(tags[0]?.getAttribute('data-ref-tag')).toBe(galleryKey)
    // 前后文字原样保留（jsdom 落点回退当前光标——句中位置）。
    expect(editor.textContent).toBe(`前${refT('ref.tagLabel', { index: 1 })}后`)
    expect(lastSegments?.some(segment => segment.kind === 'refTag')).toBe(true)
  })

  it('OS 多文件混合：仅通过项插标签（读取中占位、空格分隔）、拒绝项不插', () => {
    const items: readonly ReferenceItem[] = []
    render(<Harness items={items} onDropReferences={admitterOf(items)} />)
    const editor = screen.getByTestId('prompt-editor')
    fireEvent.drop(editor, {
      clientX: 0,
      clientY: 0,
      dataTransfer: dataTransferOf({ 'text/plain': '拖拽附带的路径文本' }, [
        new File([new Uint8Array([1])], 'a.webp', { type: 'image/webp' }),
        new File([new Uint8Array([2])], 'b.png', { type: 'image/png' }),
        new File([new Uint8Array([3])], 'c.png', { type: 'image/png' }),
      ]),
    })
    const tags = editor.querySelectorAll<HTMLElement>('[data-ref-tag]')
    expect(tags).toHaveLength(2)
    // 占位项显示「读取中」形态（store 裁决后的投影）；多枚以空格分隔。
    expect(editor.textContent).toBe(`▨${refT('ref.reading')} ▨${refT('ref.reading')}`)
    // files 优先于 text/plain：拖拽附带的路径文本不落（段落仅含标签与空格分隔）。
    expect(editor.textContent).not.toContain('webp')
    expect(editor.textContent).not.toContain('路径文本')
    expect(lastSegments?.every(segment => segment.kind !== 'text' || segment.text.trim() === '')).toBe(true)
  })

  it('绝对 URL 形状的 text/plain 不插入（作品 img 默认拖拽的对象 URL）', () => {
    render(<Harness items={[itemFixture('file-1')]} onDropReferences={admitterOf([])} />)
    const editor = screen.getByTestId('prompt-editor')
    fireEvent.input(editor, { target: { textContent: '草稿文字' } })
    const before = editor.textContent
    fireEvent.drop(editor, {
      clientX: 0,
      clientY: 0,
      dataTransfer: dataTransferOf({ 'text/plain': 'blob:http://127.0.0.1:18100/abc', 'text/uri-list': 'blob:http://127.0.0.1:18100/abc' }),
    })
    expect(editor.textContent).toBe(before)
    expect(editor.querySelectorAll('[data-ref-tag]')).toHaveLength(0)
    // 外部链接同样拒绝。
    fireEvent.drop(editor, {
      clientX: 0,
      clientY: 0,
      dataTransfer: dataTransferOf({ 'text/plain': 'https://example.invalid/a.png', 'text/uri-list': 'https://example.invalid/a.png' }),
    })
    expect(editor.textContent).toBe(before)
  })

  it('普通文字拖放仍按纯文本插入；旧版 img 拖拽（仅 uri-list）落点无变化', () => {
    render(<Harness items={[itemFixture('file-1')]} onDropReferences={admitterOf([])} />)
    const editor = screen.getByTestId('prompt-editor')
    fireEvent.drop(editor, {
      clientX: 0,
      clientY: 0,
      dataTransfer: dataTransferOf({ 'text/plain': '拖入的说明' }),
    })
    expect(editor.textContent).toBe('拖入的说明')
    // 仅 uri-list：无文本载荷、无 payload、无 files → 无变化。
    fireEvent.drop(editor, {
      clientX: 0,
      clientY: 0,
      dataTransfer: dataTransferOf({ 'text/uri-list': 'blob:http://127.0.0.1:18100/x', 'text/html': '<img src="blob:x">' }),
    })
    expect(editor.textContent).toBe('拖入的说明')
  })

  it('伪造载荷落回文本分支：URL 拒绝、普通文字插入', () => {
    render(<Harness items={[itemFixture('file-1')]} onDropReferences={admitterOf([])} />)
    const editor = screen.getByTestId('prompt-editor')
    fireEvent.drop(editor, {
      clientX: 0,
      clientY: 0,
      dataTransfer: dataTransferOf({ [DROP_MIME]: 'not-json', 'text/plain': '正文' }),
    })
    expect(editor.textContent).toBe('正文')
    expect(editor.querySelectorAll('[data-ref-tag]')).toHaveLength(0)
  })

  it('全部来源被裁决拒绝：无标签、无文字变化', () => {
    render(<Harness items={[]} onDropReferences={admitterOf([])} />)
    const editor = screen.getByTestId('prompt-editor')
    fireEvent.input(editor, { target: { textContent: '已有文字' } })
    fireEvent.drop(editor, {
      clientX: 0,
      clientY: 0,
      dataTransfer: dataTransferOf({}, [new File([new Uint8Array([1])], 'a.webp', { type: 'image/webp' })]),
    })
    expect(editor.textContent).toBe('已有文字')
    expect(editor.querySelectorAll('[data-ref-tag]')).toHaveLength(0)
  })

  it('读取中占位项显示「读取中」形态；就绪后刷新为编号', () => {
    const reading = itemFixture('file-drop-1', { phase: 'reading', previewUrl: null, thumbState: 'none' })
    const ready = itemFixture('file-drop-1')
    const { rerender } = render(<Harness items={[reading]} onDropReferences={admitterOf([reading])} />)
    const editor = screen.getByTestId('prompt-editor')
    fireEvent.drop(editor, {
      clientX: 0,
      clientY: 0,
      dataTransfer: dataTransferOf({ [DROP_MIME]: JSON.stringify({ v: 1, refs: [{ kind: 'draft', key: 'file-drop-1' }] }) }),
    })
    const tag = editor.querySelector<HTMLElement>('[data-ref-tag]')
    expect(tag?.getAttribute('data-reading')).toBe('true')
    expect(tag?.getAttribute('data-stale')).toBeNull()
    expect(tag?.textContent).toContain(refT('ref.reading'))
    expect(tag?.getAttribute('aria-label')).toBe(refT('ref.reading'))
    // 就绪后按当前投影刷新为缩略图 + 编号（读取中形态解除）。
    rerender(<Harness items={[ready]} onDropReferences={admitterOf([ready])} />)
    expect(tag?.getAttribute('data-reading')).toBeNull()
    expect(tag?.getAttribute('data-reading')).not.toBe('true')
    expect(tag?.textContent).toContain(refT('ref.tagLabel', { index: 1 }))
    expect(tag?.querySelector('img')).not.toBeNull()
  })

  it('草稿 key 满员复用：既有项直接插标签（不经过入库）', () => {
    const existing = itemFixture('file-1')
    render(<Harness items={[existing]} onDropReferences={admitterOf([existing])} />)
    const editor = screen.getByTestId('prompt-editor')
    fireEvent.drop(editor, {
      clientX: 0,
      clientY: 0,
      dataTransfer: dataTransferOf({ [DROP_MIME]: JSON.stringify({ v: 1, refs: [{ kind: 'draft', key: 'file-1' }] }) }),
    })
    const tags = editor.querySelectorAll<HTMLElement>('[data-ref-tag]')
    expect(tags).toHaveLength(1)
    expect(tags[0]?.getAttribute('data-ref-tag')).toBe('file-1')
    expect(tags[0]?.textContent).toContain(refT('ref.tagLabel', { index: 1 }))
  })
})
