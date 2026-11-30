/**
 * 平台中立红线用例：`dsh-im-router`、`dsh-im-output-card`、`dsh-im-bots`、
 * `dsh-client-ui-im` 的 `src/**` 不得含 `wecom` / `lark` / `feishu` 字面量
 * （大小写不敏感；配置与测试夹具不在扫描范围）。业务插件只经 `@yootun/dsh-im-kit`
 * 消费 IM 宿主，平台细节只属于适配器包（设计规格第 9 节）。
 * 运行：`pnpm --filter @yootun/cordis-plugin-im-adapter-wecom test`。
 */
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

const yootunRoot = fileURLToPath(new URL('../../../', import.meta.url))

/** The business plugins the red line covers, by directory under `yootun/`. */
const NEUTRAL_DIRS = [
  'plugins/dsh-im-router',
  'plugins/dsh-im-output-card',
  'plugins/dsh-im-bots',
  'plugins/dsh-client-ui-im',
] as const

/** Platform literals that must never surface in a business plugin's sources. */
const PLATFORM_PATTERN = /wecom|lark|feishu/i

/**
 * List the source files of one plugin package.
 * @param dir - directory under `yootun/`.
 * @returns paths of every `src/**` file, relative to `yootun/`.
 */
function sourceFiles(dir: string): string[] {
  const files: string[] = []
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name)
      if (entry.isDirectory()) walk(path)
      else files.push(path)
    }
  }
  walk(join(yootunRoot, dir, 'src'))
  return files
}

test('business plugins stay platform-neutral', () => {
  const offenders: string[] = []
  for (const dir of NEUTRAL_DIRS) {
    for (const path of sourceFiles(dir)) {
      if (PLATFORM_PATTERN.test(readFileSync(path, 'utf8'))) offenders.push(path)
    }
  }
  assert.deepEqual(offenders, [])
})
