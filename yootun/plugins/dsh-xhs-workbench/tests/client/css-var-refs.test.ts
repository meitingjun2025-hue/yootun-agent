/**
 * 主题变量引用守卫：workbench.module.css 里不带兜底值的 `var(--dsw-*)` 引用，变量必须在
 * 主题层（packages/client/ui-theme/src/styles）有定义。未定义的变量使整条声明在计算时
 * 失效，样式静默丢失（例如行分隔线不显示），类型检查与类引用守卫都发现不了。
 * BASELINE 是本守卫引入时已存在的失效引用（品牌主色等区域，另立任务处理），只允许减少。
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const packageDir = process.cwd()
const stylesDir = join(packageDir, '..', '..', '..', 'packages', 'client', 'ui-theme', 'src', 'styles')
const stylesheet = join(packageDir, 'src', 'client', 'workbench.module.css')

/** 已存在的失效引用（变量名 → 无兜底引用次数）。 */
const BASELINE: Record<string, number> = {
  '--dsw-alias-business-primary': 14,
  '--dsw-alias-label-link': 1,
  '--dsw-alias-state-warning-primary': 1,
}

/** 剥块注释：注释里出现的变量文本不参与解析。 */
function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//gu, ' ')
}

function cssFilesUnder(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith('.css'))
    .map(entry => join(entry.parentPath, entry.name))
}

function sortedCounts(map: Map<string, number>): Record<string, number> {
  return Object.fromEntries([...map].sort())
}

/** 正则分组值：所用模式的分组均为必选，缺失即解析逻辑有误。 */
function requiredGroup(match: RegExpExecArray, index: number): string {
  const value = match[index]
  if (value === undefined) throw new Error(`正则第 ${index} 个分组缺失`)
  return value
}

const defined = new Set<string>()
for (const file of cssFilesUnder(stylesDir)) {
  const text = stripComments(readFileSync(file, 'utf8'))
  for (const match of text.matchAll(/(--dsw-[A-Za-z0-9-]+)\s*:/gu)) defined.add(requiredGroup(match, 1))
}

/** 变量未在主题层定义、且引用处没写兜底值的次数。 */
const missing = new Map<string, number>()
for (const match of stripComments(readFileSync(stylesheet, 'utf8')).matchAll(/var\(\s*(--dsw-[A-Za-z0-9-]+)\s*([,)])/gu)) {
  const name = requiredGroup(match, 1)
  if (requiredGroup(match, 2) === ',' || defined.has(name)) continue
  missing.set(name, (missing.get(name) ?? 0) + 1)
}

describe('workbench.module.css 主题变量引用守卫', () => {
  it('无兜底的 var(--dsw-*) 引用在主题层有定义，失效引用不超出基线', () => {
    const beyond = new Map([...missing].filter(([name]) => !(name in BASELINE)))
    expect(sortedCounts(beyond), '新增了主题层未定义且无兜底值的变量引用').toEqual({})
  })

  it('基线与实际失效引用一致：消除一处即同步删除对应条目', () => {
    expect(sortedCounts(missing), '失效引用与基线不一致，按实际结果更新 BASELINE').toEqual(BASELINE)
  })
})
