/**
 * yootun 测试入口接线守卫：判定包内文件名像测试的文件是否会被该包的 test 脚本
 * 执行。识别 `node --test` 段的路径参数与 vitest 段的 `include`（静态字面量），
 * 其余测试入口形态（`tsx` 直跑、经其它脚本间接执行、vitest `include` 引用变量
 * 等）按无法判定处理并报出，不静默放过。无命令行入口：typecheck-tests.mjs 把
 * testWiringViolations() 计入门禁通过条件，self-test.mjs 用表驱动用例覆盖各
 * 纯函数。规则全文见 docs/test-type-safety-standard.md 与
 * docs/1204/features/test-wiring-guard.md 第二节。
 * @module
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, matchesGlob, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

/** 文件名像测试的形态（*.test.* 与 *.spec.*，含全部 JS/TS 扩展名）。 */
export const TEST_FILE_NAME = /\.(test|spec)\.[cm]?[jt]sx?$/u

/** vitest 配置未写 `include` 键或包没有 vitest 配置文件时的覆盖模式（vitest 官方默认）。 */
const VITEST_DEFAULT_INCLUDE = ['**/*.{test,spec}.?(c|m)[jt]s?(x)']

/** 文件路径的 posix 形式（Windows 分隔符归一）。 */
const toPosix = path => path.replaceAll('\\', '/')

/**
 * 解析包的 `scripts.test`：按 `&&` 切段并 trim，段内按空白切记号。段以 `node`、
 * `--test` 开头时取其后记号里非 `--` 旗标者为路径（去掉首尾单引号或双引号）；
 * 段以 `vitest`、`pnpm exec vitest`、`pnpm vitest`、`npx vitest` 开头时视为运行
 * vitest；其余段不识别、不产生任何覆盖。
 * @param script - `package.json` 的 `scripts.test`，可为 `undefined`。
 * @returns `hasTestScript` 是否有脚本；`nodePatterns` 是全部 `node --test` 路径；
 *   `runsVitest` 是否有运行 vitest 的段。
 */
export function parseTestScript(script) {
  if (typeof script !== 'string') return { hasTestScript: false, nodePatterns: [], runsVitest: false }
  const nodePatterns = []
  let runsVitest = false
  for (const segment of script.split('&&')) {
    const tokens = segment.trim().split(/\s+/u).filter(token => token !== '')
    if (tokens[0] === 'node' && tokens[1] === '--test') {
      for (const token of tokens.slice(2)) {
        if (token.startsWith('--')) continue
        nodePatterns.push(token.replace(/^['"]/u, '').replace(/['"]$/u, ''))
      }
      continue
    }
    if (tokens[0] === 'vitest'
      || (tokens[0] === 'pnpm' && (tokens[1] === 'vitest' || (tokens[1] === 'exec' && tokens[2] === 'vitest')))
      || (tokens[0] === 'npx' && tokens[1] === 'vitest')) runsVitest = true
  }
  return { hasTestScript: true, nodePatterns, runsVitest }
}

/**
 * 跳过一个字符串字面量（含 `\` 转义），返回结束引号的下标；未闭合时返回文本末尾。
 * @param text - 被扫描的配置文本。
 * @param start - 开头引号的下标。
 * @returns 结束引号的下标。
 */
function skipStringLiteral(text, start) {
  const quote = text[start]
  for (let index = start + 1; index < text.length; index += 1) {
    if (text[index] === '\\') {
      index += 1
      continue
    }
    if (text[index] === quote) return index
  }
  return text.length
}

/**
 * 从配置文本取一个键的字符串数组字面量：键与取值之间只允许空白，取值须是配平的
 * 方括号数组，模式取数组内的全部字符串字面量（空数组是合法的零覆盖）。
 * @param text - 被扫描的配置文本。
 * @param key - 配置键名（`include` 或 `exclude`）。
 * @returns `present` 为 false 表示文本里没有该键；`patterns` 为 null 表示有键但
 *   取不到方括号字符串数组字面量，否则为字面量数组。
 */
function bracketLiterals(text, key) {
  const match = new RegExp(`\\b${key}\\s*:`, 'u').exec(text)
  if (match === null) return { present: false, patterns: null }
  let cursor = match.index + match[0].length
  while (cursor < text.length && /\s/u.test(text[cursor])) cursor += 1
  if (text[cursor] !== '[') return { present: true, patterns: null }
  let depth = 0
  let end = -1
  for (let index = cursor; index < text.length; index += 1) {
    const character = text[index]
    if (character === "'" || character === '"') {
      index = skipStringLiteral(text, index)
      continue
    }
    if (character === '[') depth += 1
    else if (character === ']') {
      depth -= 1
      if (depth === 0) {
        end = index
        break
      }
    }
  }
  if (end < 0) return { present: true, patterns: null }
  const body = text.slice(cursor, end + 1)
  const patterns = []
  for (const literal of body.matchAll(/'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"/gu)) patterns.push(literal[0].slice(1, -1))
  return { present: true, patterns }
}

/**
 * 从 vitest / vite 配置文本取 `include` 与 `exclude` 的字符串数组字面量，只认
 * 静态字面量、不做求值；有键但取不到字面量（如引用了变量）时按无法判定处理。
 * @param text - vitest 或 vite 配置文件的文本。
 * @returns `include` 为 null（文本里没有该键）或字面量数组；`exclude` 无键为空
 *   数组；`unparseable` 为 `include` 或 `exclude` 有键但取不到字面量。
 */
export function parseVitestConfig(text) {
  const include = bracketLiterals(text, 'include')
  const exclude = bracketLiterals(text, 'exclude')
  return {
    include: include.present ? include.patterns : null,
    exclude: exclude.present ? (exclude.patterns ?? []) : [],
    unparseable: (include.present && include.patterns === null) || (exclude.present && exclude.patterns === null),
  }
}

/**
 * 读包的测试入口：`package.json` 的 `scripts.test` 交给 parseTestScript，脚本
 * 运行 vitest 时依次找 `vitest.config.{ts,mts,js,mjs}`、`vite.config.{ts,mts,js,mjs}`
 * 交给 parseVitestConfig。`package.json` 读不到或 JSON 非法时抛出：包清单损坏
 * 不静默放过。`runsVitest` 为 false 时 vitest 三项全空。
 * @param packageDir - 包目录的绝对路径。
 * @returns `vitestInclude` 已把「没有 `include` 键或没有配置文件」落为 vitest
 *   默认模式，其余见 parseTestScript 与 parseVitestConfig。
 */
export function testEntryOf(packageDir) {
  const script = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8')).scripts?.test
  const entry = { ...parseTestScript(script), vitestInclude: [], vitestExclude: [], vitestUnparseable: false }
  if (!entry.runsVitest) return entry
  let text = null
  for (const name of ['vitest.config.ts', 'vitest.config.mts', 'vitest.config.js', 'vitest.config.mjs', 'vite.config.ts', 'vite.config.mts', 'vite.config.js', 'vite.config.mjs']) {
    const path = join(packageDir, name)
    if (!existsSync(path)) continue
    text = readFileSync(path, 'utf8')
    break
  }
  const parsed = text === null ? { include: null, exclude: [], unparseable: false } : parseVitestConfig(text)
  entry.vitestInclude = parsed.include ?? VITEST_DEFAULT_INCLUDE
  entry.vitestExclude = parsed.exclude
  entry.vitestUnparseable = parsed.unparseable
  return entry
}

/**
 * 判定测试文件是否被测试入口覆盖：被任一 `node --test` 路径模式命中，或脚本
 * 运行 vitest 且被 `include` 任一命中、不被任一 `exclude` 命中。包没有 test
 * 脚本时报出全部文件；vitest 的 include / exclude 无法判定时只认 `node --test` 路径。
 * @param testFiles - 相对包目录的 posix 路径数组。
 * @param entry - `testEntryOf` 的返回值。
 * @returns 未接入的文件，条目顺序与 `testFiles` 一致。
 */
export function unwiredTestFiles(testFiles, entry) {
  if (!entry.hasTestScript) return testFiles.map(path => ({ path, reason: '包没有 test 脚本' }))
  if (entry.vitestUnparseable) {
    return testFiles
      .filter(path => !entry.nodePatterns.some(pattern => matchesGlob(path, pattern)))
      .map(path => ({ path, reason: 'vitest 的 include / exclude 不是字符串数组字面量，无法判定' }))
  }
  const wired = path => entry.nodePatterns.some(pattern => matchesGlob(path, pattern))
    || (entry.runsVitest
      && entry.vitestInclude.some(pattern => matchesGlob(path, pattern))
      && !entry.vitestExclude.some(pattern => matchesGlob(path, pattern)))
  return testFiles
    .filter(path => !wired(path))
    .map(path => ({ path, reason: 'test 脚本不会执行它（node --test 路径与 vitest include 均未覆盖）' }))
}

/**
 * 包内文件名像测试的文件（相对包目录的 posix 路径），递归跳过 node_modules、
 * lib、dist 三个目录。
 * @param packageDir - 包目录的绝对路径。
 * @returns 相对包目录的 posix 路径数组。
 */
function testFilesOf(packageDir) {
  const files = []
  const walk = dir => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === 'lib' || entry.name === 'dist') continue
      const path = join(dir, entry.name)
      if (entry.isDirectory()) walk(path)
      else if (TEST_FILE_NAME.test(entry.name)) files.push(toPosix(relative(packageDir, path)))
    }
  }
  walk(packageDir)
  return files
}

/**
 * 扫描 yootun 分区全部包（`yootun/plugins` 与 `yootun/packages` 下含 package.json
 * 的目录），返回文件名像测试却不被该包 test 脚本执行的文件。yootun 根取本文件
 * 所在目录的上一级，不依赖当前工作目录。
 * @returns 按 `package` 再按 `path` 字典序排序的违规清单；`package` 为包目录名，
 *   `path` 为相对仓库根的 posix 路径。
 */
export function testWiringViolations() {
  const yootunRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
  const repositoryRoot = join(yootunRoot, '..')
  const violations = []
  for (const group of ['plugins', 'packages']) {
    const groupDir = join(yootunRoot, group)
    for (const entry of readdirSync(groupDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || !existsSync(join(groupDir, entry.name, 'package.json'))) continue
      const packageDir = join(groupDir, entry.name)
      const unwired = unwiredTestFiles(testFilesOf(packageDir), testEntryOf(packageDir))
      const prefix = toPosix(relative(repositoryRoot, packageDir))
      violations.push(...unwired.map(({ path, reason }) => ({ package: entry.name, path: `${prefix}/${path}`, reason })))
    }
  }
  return violations.sort((a, b) => a.package === b.package ? a.path.localeCompare(b.path) : a.package.localeCompare(b.package))
}
