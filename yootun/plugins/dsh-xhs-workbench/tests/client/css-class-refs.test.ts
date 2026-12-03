/**
 * 样式引用守卫（2026-12-03 真机反馈修复轮）：src/client 所有 `css.<name>` 引用
 * 必须能对上 workbench.module.css 的类定义。css-modules.d.ts 是
 * Record<string, string>，类被删除后引用方编译期不报错、运行期样式静默裸奔
 * （11-21 删 .accountsNotice* / .hbError 后组件无样式即此形态）。css 与
 * ts/tsx 两边都先剥注释再解析：注释掉的类视为已删除，守卫随之变红。
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const clientDir = join(process.cwd(), 'src', 'client')

/** 剥块注释与行注释（注释里出现的 css.xxx / .cls 样文本不参与解析）。 */
function stripComments(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//gu, ' ')
    .replace(/\/\/[^\n]*/gu, '')
}

const cssText = stripComments(readFileSync(join(clientDir, 'workbench.module.css'), 'utf8'))
const defined = new Set([...cssText.matchAll(/\.([A-Za-z][A-Za-z0-9_-]*)/gu)].map(match => match[1]))

describe('workbench.module.css 类引用守卫', () => {
  it('src/client 所有 css.<name> 引用都在样式表中有类定义', () => {
    const missing: string[] = []
    for (const entry of readdirSync(clientDir, { withFileTypes: true })) {
      if (!entry.isFile() || !/\.(ts|tsx)$/u.test(entry.name)) continue
      const text = stripComments(readFileSync(join(clientDir, entry.name), 'utf8'))
      // 仅字面访问 css.<标识符>（数字开头等非类名片段天然不在正则内）。
      for (const match of text.matchAll(/\bcss\.([A-Za-z][A-Za-z0-9_]*)/gu)) {
        const name = match[1]
        if (!defined.has(name)) missing.push(`${entry.name}: css.${name}`)
      }
    }
    expect(missing).toEqual([])
  })
})
