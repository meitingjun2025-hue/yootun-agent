/**
 * 创作台窄视口断点契约（vitest，纯源码断言；实施单
 * `docs/1218/features/creative-workbench-narrow-viewport-unknown-states.md`）：
 * 容器查询在 jsdom 不生效，断点的可自动化部分收为样式表源码契约——
 *
 * - ≤1119（现场约 970 的反馈宽度）：近史栏仍是三栏布局的首列（76px 紧凑单列
 *   缩略图），没有被 display:none 收起，历史浮层入口按钮也不出现。
 * - ≤879：近史栏才收起，历史按钮入口改为可见（更窄时最近生成仍可达）。
 * - ≥1120 三栏常驻：历史按钮默认 display:none，不进 a11y 树。
 * 运行：`pnpm --filter @yootun/dsh-creative-workbench test`（vitest 段）。
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const css = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src', 'client', 'workbench.module.css'), 'utf8')

/** 取指定 @container 断点块的源码文本（按 max-width 值定位；块内不嵌套同名查询）。 */
function containerBlock(maxWidth: number): string {
  const marker = `@container yootun-kit-page (max-width: ${String(maxWidth)}px)`
  const start = css.indexOf(marker)
  expect(start, `样式表应包含 ${marker} 断点块`).toBeGreaterThan(-1)
  const open = css.indexOf('{', start)
  let depth = 0
  for (let i = open; i < css.length; i += 1) {
    if (css[i] === '{') depth += 1
    if (css[i] === '}') {
      depth -= 1
      if (depth === 0) return css.slice(start, i + 1)
    }
  }
  throw new Error(`断点块 ${marker} 未闭合`)
}

describe('创作台窄视口断点契约', () => {
  it('≤1119 保留紧凑单列近史栏：首列 76px、不收起近史、不出历史按钮', () => {
    const block = containerBlock(1119)
    expect(block).toContain('grid-template-columns: 76px minmax(0, 1fr) 336px')
    expect(block).toContain('.historyItems')
    expect(block).toContain('grid-template-columns: minmax(0, 1fr)')
    // 近史栏在该档不被隐藏；历史按钮也不在该档出现（否则与紧凑近史栏重复入口）。
    expect(block).not.toMatch(/historyPane[^{]*\{[^}]*display:\s*none/)
    expect(block.includes('historyButton')).toBe(false)
  })

  it('≤879 才收起近史栏：历史按钮入口可见，堆叠单列', () => {
    const block = containerBlock(879)
    expect(block).toMatch(/\.workbenchGrid > \.historyPane\s*\{\s*display:\s*none/)
    expect(block).toMatch(/\.historyButton\s*\{\s*display:\s*inline-flex/)
    expect(block).toContain('grid-template-columns: minmax(0, 1fr)')
  })

  it('≥1120 三栏常驻：历史按钮默认不显示，不进可访问树', () => {
    const rule = css.slice(css.indexOf('.historyButton {'), css.indexOf('}', css.indexOf('.historyButton {')))
    expect(rule).toMatch(/display:\s*none/)
  })
})
