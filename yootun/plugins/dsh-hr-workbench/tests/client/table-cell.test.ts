/**
 * 表格单元 display 不变量与操作记录表列宽模型（source plane 静态断言）：
 * vitest 下 CSS module 是 mock、jsdom 没有布局引擎，`getComputedStyle` 算不出
 * display，列宽也无从计算，因此直接读 src/client 源码与样式表断言。
 * 不变量一：直接用在 td 上的类若声明了非 table-cell 的 display（块级 / flex
 * 都会把该 td 推出表格单元，浏览器改包匿名单元格，同行相邻的同类 td 并入
 * 一格、行内格数少于表头，后续列整体串位），样式表必须另有
 * `td.X { display: table-cell }` 规则恢复表格单元。不变量二：操作记录表的
 * 列宽模型按声明锁定——四列表头 `width: 1%` 收内容宽、对象列格
 * `max-width: 0` 使标识完整宽度不参与列最小宽、标识 span 携带 ellipsis
 * 截断声明。不变量三：逐笔明细表的列宽模型按声明锁定——除事由列外十一列
 * 表头 `width: 1%` 收内容宽、单元格左右内边距 8px、事由格 `max-width: 0`
 * 使事由全文不参与列最小宽、员工花名 / 规则 Tag 外包 / 不换行格
 * `white-space: nowrap`。
 * @module
 */
// @vitest-environment node
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const packageDir = process.cwd()
const clientDir = join(packageDir, 'src', 'client')
const stylesheetPath = join(clientDir, 'workbench.module.css')

/** 一条顶层 CSS 规则。 */
interface CssRule {
  /** 原文选择器（连续空白折叠为单空格；多分支以逗号分隔）。 */
  selector: string
  /** 声明区（属性名小写，重复属性取后值）。 */
  declarations: Map<string, string>
}

/** src/client 下全部 .tsx 文件（含子目录）。 */
function tsxFiles(dir: string): string[] {
  const files: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) files.push(...tsxFiles(path))
    else if (entry.isFile() && entry.name.endsWith('.tsx')) files.push(path)
  }
  return files
}

/** 朴素解析：去注释后逐个顶层「选择器 { 声明 }」块。@container 等 at-rule
    整体跳过（本样式表的 at-rule 只有容器断点，内部无 td 直用类规则）；无
    @media / 选择器嵌套需要展开。 */
function parseRules(source: string): CssRule[] {
  const text = source.replace(/\/\*[\s\S]*?\*\//gu, '')
  const rules: CssRule[] = []
  let index = 0
  while (index < text.length) {
    const open = text.indexOf('{', index)
    if (open === -1) break
    let depth = 1
    let cursor = open + 1
    while (depth > 0 && cursor < text.length) {
      const ch = text[cursor]
      if (ch === '{') depth += 1
      else if (ch === '}') depth -= 1
      cursor += 1
    }
    const selector = text.slice(index, open).trim().replace(/\s+/gu, ' ')
    if (!selector.startsWith('@')) {
      const declarations = new Map<string, string>()
      for (const raw of text.slice(open + 1, cursor - 1).split(';')) {
        const colon = raw.indexOf(':')
        if (colon === -1) continue
        declarations.set(raw.slice(0, colon).trim().toLowerCase(), raw.slice(colon + 1).trim())
      }
      rules.push({ selector, declarations })
    }
    index = cursor
  }
  return rules
}

/** 选择器各分支的主体类名：主体即最后一个复合段，形如 `.X` 或 `td.X`
    （祖先前缀如 `.planBody .accountMono` 只看最后一段）；无类主体的分支
    （元素 / 伪类链尾等）不产生条目。 */
function subjectClasses(selector: string): string[] {
  const names: string[] = []
  for (const branch of selector.split(',')) {
    const last = branch.trim().split(/\s+/u).pop() ?? ''
    const match = last.match(/^(?:[\w-]+)?\.([\w-]+)$/u)
    if (match !== null) names.push(match[1] as string)
  }
  return names
}

/** 直接写成 `<td className={css.X}>` 的单类名集合。模板字符串 / 数组拼合的
    多类写法（如 `${css.numCol} ${css.warnValue}`）不在覆盖范围。 */
function tdClasses(): Set<string> {
  const names = new Set<string>()
  for (const file of tsxFiles(clientDir)) {
    for (const match of readFileSync(file, 'utf8').matchAll(/<td className=\{css\.([\w-]+)\}/gu)) {
      names.add(match[1] as string)
    }
  }
  return names
}

const rules = parseRules(readFileSync(stylesheetPath, 'utf8'))

describe('表格单元 display 不变量与操作记录表 / 逐笔明细表列宽模型（workbench.module.css × client 用法）', () => {
  it('td.accountMono 规则声明 display: table-cell（块级 .accountMono 是花名下方账号段的样式，落到 td 上须保持表格单元）', () => {
    const rule = rules.find(rule => rule.selector === 'td.accountMono')
    expect(rule, 'workbench.module.css 缺少 td.accountMono 规则').toBeDefined()
    expect(rule?.declarations.get('display')).toBe('table-cell')
  })

  it('直接用在 td 上的类：凡声明了非 table-cell 的 display，必须有 td.X { display: table-cell } 补偿规则', () => {
    const classes = tdClasses()
    expect(classes.size, 'td 单类名扫描应命中直用类（accountMono 等）').toBeGreaterThanOrEqual(8)
    const failures: string[] = []
    for (const className of [...classes].sort()) {
      const own = rules.filter(rule => subjectClasses(rule.selector).includes(className))
      const offenders = own.filter(rule => {
        const display = rule.declarations.get('display')
        return display !== undefined && display.toLowerCase() !== 'table-cell'
      })
      if (offenders.length === 0) continue
      const compensated = own.some(rule =>
        rule.selector.split(',').some(branch => branch.trim() === `td.${className}`)
        && rule.declarations.get('display')?.toLowerCase() === 'table-cell')
      if (!compensated) {
        failures.push(offenders.map(rule =>
          `类 css.${className} 直接用在 td 上，但规则「${rule.selector}」声明 display: ${rule.declarations.get('display')}；样式表缺少 td.${className} { display: table-cell } 补偿规则，该 td 会被包进匿名单元格，同行相邻同类 td 并入一格、行内格数少于表头`).join('\n'))
      }
    }
    expect(failures, `表格单元 display 不变量被破坏：\n${failures.join('\n')}`).toEqual([])
  })

  it('操作记录表列宽模型声明：四列表头 width: 1%；对象列格 max-width: 0 + overflow: hidden；标识 span text-overflow: ellipsis + white-space: nowrap', () => {
    const headerRule = rules.find(rule => rule.selector === '.auditTable th:not(.auditObjectCol)')
    expect(headerRule, 'workbench.module.css 缺少 .auditTable th:not(.auditObjectCol) 规则').toBeDefined()
    expect(headerRule?.declarations.get('width')).toBe('1%')
    const objectColRule = rules.find(rule => rule.selector === '.auditObjectCol')
    expect(objectColRule, 'workbench.module.css 缺少 .auditObjectCol 规则').toBeDefined()
    expect(objectColRule?.declarations.get('max-width')).toBe('0')
    expect(objectColRule?.declarations.get('overflow')).toBe('hidden')
    const monoRule = rules.find(rule => rule.selector === '.auditObjectCell .accountMono')
    expect(monoRule, 'workbench.module.css 缺少 .auditObjectCell .accountMono 规则').toBeDefined()
    expect(monoRule?.declarations.get('text-overflow')).toBe('ellipsis')
    expect(monoRule?.declarations.get('white-space')).toBe('nowrap')
  })

  it('逐笔明细表列宽模型声明：除事由列外十一列表头 width: 1%；单元格左右内边距 8px；事由格 max-width: 0；员工花名 / 规则 Tag 外包 / 不换行格 white-space: nowrap', () => {
    const headerRule = rules.find(rule => rule.selector === '.ledgerTable th:not(.reasonCol)')
    expect(headerRule, 'workbench.module.css 缺少 .ledgerTable th:not(.reasonCol) 规则').toBeDefined()
    expect(headerRule?.declarations.get('width')).toBe('1%')
    const paddingRule = rules.find(rule => rule.selector === '.ledgerTable th, .ledgerTable td')
    expect(paddingRule, 'workbench.module.css 缺少 .ledgerTable th, .ledgerTable td 规则').toBeDefined()
    expect(paddingRule?.declarations.get('padding-left')).toBe('8px')
    expect(paddingRule?.declarations.get('padding-right')).toBe('8px')
    const reasonColRule = rules.find(rule => rule.selector === '.ledgerTable td.reasonCol')
    expect(reasonColRule, 'workbench.module.css 缺少 .ledgerTable td.reasonCol 规则').toBeDefined()
    expect(reasonColRule?.declarations.get('max-width')).toBe('0')
    const nowrapRule = rules.find(rule => rule.selector === '.ledgerTable .employeeName, .ledgerTable .ruleTagWrap, .ledgerTable .nowrapCell')
    expect(nowrapRule, 'workbench.module.css 缺少 .ledgerTable .employeeName, .ledgerTable .ruleTagWrap, .ledgerTable .nowrapCell 规则').toBeDefined()
    expect(nowrapRule?.declarations.get('white-space')).toBe('nowrap')
  })
})
