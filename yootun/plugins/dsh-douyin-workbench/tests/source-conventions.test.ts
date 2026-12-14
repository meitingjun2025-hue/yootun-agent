/**
 * 包级源码约定测试（node --test）：本包 src/ 与 tests/ 剔除注释后禁止
 * `as unknown[]` / `as unknown` / `<unknown>` / `as never` 断言（no-new-
 * unknown-assertions 规则的包级锁；守卫式投影替代，见 parse.ts
 * recordRowsLike 与 schema.ts recordOf）。
 * 运行：`node --test tests/source-conventions.test.ts`。
 */
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { ACTION_SCHEMAS } from '../src/route.ts'
// client 纯函数模块：node --test 直接加载即验证其无运行时依赖（仅 import type）。
import { DIRECTOR_MAX } from '../src/client/members.ts'

const ROOT = new URL('..', import.meta.url).pathname

/** 递归收集 .ts/.tsx 源文件。 */
function sourceFiles(dir: string): string[] {
  const files: string[] = []
  for (const name of readdirSync(dir)) {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) {
      files.push(...sourceFiles(path))
      continue
    }
    if (name.endsWith('.ts') || name.endsWith('.tsx')) files.push(path)
  }
  return files
}

function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//gu, '').replace(/\/\/[^\n]*/gu, '')
}

test('本包 src/ 与 tests/ 无 unknown/never 类型断言（守卫式投影替代）', () => {
  // `\bas unknown` 只匹配断言形态（"has unknown" 等普通文本不命中）；
  // `<unknown>` 排除泛型位置（Promise<unknown>/Set<...> 的 < 前是单词字符）。
  const banned = new RegExp(String.raw`\bas\s+unknown\b|(?<![\w$>])<unknown>|\bas\s+never\b`, 'u')
  const offenders: string[] = []
  const files = [...sourceFiles(join(ROOT, 'src')), ...sourceFiles(join(ROOT, 'tests'))]
    // 本测试自身的规则文本含匹配字面量，自排除。
    .filter(path => !path.endsWith('tests/source-conventions.test.ts'))
  for (const path of files) {
    if (stripComments(readFileSync(path, 'utf8')).match(banned) !== null) offenders.push(path)
  }
  assert.deepEqual(offenders, [], '发现禁用断言，改为类型守卫或 schema 投影（recordOf 同款）')
})

test('MEMBER_DEPARTMENT 字面量的 src/ 逻辑消费方只有 members.ts（词典文案除外；1214 实施单 §6.4）', () => {
  const literal = '新媒体部'
  // locales.ts 是 locale-owned 文案事实源：member.notInDirectory 与
  // member.directoryEmpty 两条文案（实施单 §6.11 逐字）含部门名，不属于
  // 部门判定逻辑，不参与本对账。
  const offenders = sourceFiles(join(ROOT, 'src'))
    .filter(path => !path.endsWith(join('client', 'locales.ts')))
    .map(path => ({ path, text: readFileSync(path, 'utf8') }))
    .filter(file => file.text.includes(literal))
    .map(file => file.path)
  assert.deepEqual(offenders, [join(ROOT, 'src', 'members.ts')], '部门字面量只允许出现在 members.ts 与词典文案（逻辑消费方一律引 MEMBER_DEPARTMENT 常量）')
})

test('client DIRECTOR_MAX = 路由 account.member.set directors.maxItems = tools MEMBER_DIRECTOR_MAX（以路由上限为代理；1214 实施单 §6.6/§7.2）', () => {
  const schema = ACTION_SCHEMAS['account.member.set']
  assert.ok(schema !== undefined, 'account.member.set 契约缺失')
  assert.ok(schema.arrays !== undefined && schema.arrays.directors !== undefined, 'account.member.set 缺 directors 数组上限')
  assert.equal(schema.arrays.directors.maxItems, DIRECTOR_MAX)
})
