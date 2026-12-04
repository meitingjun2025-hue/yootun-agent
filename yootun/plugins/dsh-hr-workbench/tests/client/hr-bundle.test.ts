/**
 * 源码层契约（source plane，始终运行）：kit 样式表装载清单与构建脚本容器名
 * 配置。清单以实施单 §3.4 冻结的 8 张全集为断言源（骨架单元的占位只消费其中
 * 四张，台账页四张随下一提交单元落地消费）；「实际消费 ⊆ 清单」方向守护新增
 * 组件漏样式，页面齐全后升级为严格相等推导（同 xhs-bundle.test.ts 口径）。
 * bundle 产物侧的样式表元数据断言在 `pnpm run build` 的收尾脚本
 * `tests/client/verify-bundle-stylesheets.mjs` 执行（artifact plane，明确依赖
 * 构建；两个 plane 不互相替代）。
 * @module
 */
// @vitest-environment node
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const packageDir = process.cwd()
const clientDir = join(packageDir, 'src', 'client')
const kitSrc = join(packageDir, '..', '..', 'packages', 'dsh-client-ui-kit', 'src')
const presetSource = readFileSync(join(packageDir, '..', '..', '..', 'packages', 'client', 'tsdown.client.ts'), 'utf8')

/** 实施单 §3.4 冻结的 8 张样式表全集（kit-styles.ts 的断言源）。 */
const FROZEN_STYLESHEETS = [
  'data-card.module.css',
  'data-state.module.css',
  'filter-bar.module.css',
  'filter-menu.module.css',
  'kpi-card.module.css',
  'page-shell.module.css',
  'pager.module.css',
  'plugin-header.module.css',
]

/** 无样式表的 kit 导出名（locale / 翻译 / provider / 类型）。 */
const NO_STYLESHEET_EXPORTS = new Set([
  'createKitTranslate', 'KitLocaleProvider', 'useKitLocale', 'NS', 'en', 'zh',
  'LOCALE_PLACEHOLDERS', 'YtKitLocaleKey', 'YT_CHART_VARS', 'ytChartStyle',
  'DataStateKind', 'DataStateProps', 'DataStateShape', 'FilterChip', 'KpiDeltaDirection',
])

/** 组件名 → 样式表文件的登记例外（其余按 kit 文件命名 kebab-case 推导）。 */
const IRREGULAR_FILES: Readonly<Record<string, string>> = {
  PluginPageShell: 'page-shell.module.css',
}

/** kebab-case 组件名 → kit 样式表文件名。 */
function stylesheetFileOf(component: string): string {
  return IRREGULAR_FILES[component] ?? `${component.replace(/([a-z0-9])([A-Z])/gu, '$1-$2').toLowerCase()}.module.css`
}

/** 一份源码里从 kit 桶导入的组件名集合。 */
function consumedKitComponentsIn(source: string): Set<string> {
  const names = new Set<string>()
  for (const match of source.matchAll(/import \{([^}]+)\} from '@yootun\/dsh-client-ui-kit'/gu)) {
    for (const raw of (match[1] ?? '').split(',')) {
      const name = raw.trim().split(/\s+as\s+/u)[0]?.trim().replace(/^type /u, '') ?? ''
      if (name !== '' && !NO_STYLESHEET_EXPORTS.has(name)) names.add(name)
    }
  }
  return names
}

/** client 源码里从 kit 桶导入的组件名集合（kit-styles.ts 自身除外）。 */
function consumedKitComponents(): Set<string> {
  const names = new Set<string>()
  for (const file of readdirSync(clientDir).sort()) {
    if (!file.endsWith('.ts') && !file.endsWith('.tsx')) continue
    if (file === 'kit-styles.ts') continue
    consumedKitComponentsIn(readFileSync(join(clientDir, file), 'utf8'))
      .forEach(name => names.add(name))
  }
  return names
}

describe('kit 样式表装载清单（源码层）', () => {
  const declared = [...readFileSync(join(clientDir, 'kit-styles.ts'), 'utf8').matchAll(/'@yootun\/dsh-client-ui-kit\/src\/([\w-]+\.module\.css)'/gu)]
    .map(match => match[1] as string)

  it('清单与实施单 §3.4 冻结的 8 张全集一致，无缺漏、无冗余', () => {
    expect([...declared].sort()).toEqual([...FROZEN_STYLESHEETS].sort())
  })

  it('清单里每张样式表在 kit 源码中真实存在', () => {
    expect(declared.length).toBeGreaterThan(0)
    for (const file of declared) {
      expect(existsSync(join(kitSrc, file)), `${file} exists`).toBe(true)
    }
  })

  it('实际消费的 kit 组件样式表是清单的子集（防新增组件漏样式）', () => {
    const declaredSet = new Set(declared)
    const consumed = [...consumedKitComponents()].map(stylesheetFileOf)
    expect(consumed.length, '客户端至少消费一个带样式的 kit 组件').toBeGreaterThan(0)
    for (const file of consumed) {
      expect(declaredSet.has(file), `消费的 ${file} 未在 kit-styles.ts 声明`).toBe(true)
    }
  })
})

describe('构建脚本容器名配置（源码层，防哈希化回退）', () => {
  it('tsdown.client.ts 两处 cssModules 均声明 container: false', () => {
    const sites = presetSource.match(/cssModules: \{ pattern: '\[hash\]_\[local\]', container: false \}/gu) ?? []
    expect(sites.length).toBeGreaterThanOrEqual(2)
    // 任何未带 container: false 的 module.css 编译点都是回退。
    expect(presetSource.match(/cssModules: \{ pattern: '\[hash\]_\[local\]' \}/gu)).toBeNull()
  })
})
