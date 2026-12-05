/**
 * 平台中立红线用例：`dsh-im-router`、`dsh-im-output-card`、`dsh-im-output-text`、
 * `dsh-im-bots`、`dsh-client-ui-im`、`dsh-im-reactions`、`dsh-im-approval` 的
 * `src/**` 不得含 `wecom` / `lark` / `feishu` / `weixin` 字面量（大小写不敏感；
 * 配置与测试夹具不在扫描范围）。业务插件只经 `@yootun/dsh-im-kit` 消费 IM 宿
 * 主，平台细节只属于适配器与平台专属包（微信接入设计规格第 10 节）；工作表
 * 情回应插件的表情 key 表同样住门面库（真机联调修复轮 3）。企微适配器是
 * bundle 的必改依赖，本用例在此包运行——微信适配器包内不重复放一份，避免两
 * 份清单漂移。
 * 三处精确豁免：`dsh-im-bots/src/catalog.ts`（适配器目录表——用例另行断言其
 * 不含 `if (` / `switch (`）、`dsh-client-ui-im/src/client/locales.ts`（文案
 * 词典）与 `dsh-client-ui-im/src/client/platform-art.tsx`（平台显示资产，同
 * locales 豁免口径）。其余文件零容忍。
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
  'plugins/dsh-im-output-text',
  'plugins/dsh-im-bots',
  'plugins/dsh-client-ui-im',
  'plugins/dsh-im-reactions',
  'plugins/dsh-im-approval',
] as const

/** The exact files the red line exempts (relative to `yootun/`), each with its own case below. */
const EXEMPT_FILES = [
  'plugins/dsh-im-bots/src/catalog.ts',
  'plugins/dsh-client-ui-im/src/client/locales.ts',
  'plugins/dsh-client-ui-im/src/client/platform-art.tsx',
] as const

/** Platform literals that must never surface in a business plugin's sources. */
const PLATFORM_PATTERN = /wecom|lark|feishu|weixin/i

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

test('business plugins stay platform-neutral outside the three exempt files', () => {
  const offenders: string[] = []
  for (const dir of NEUTRAL_DIRS) {
    for (const path of sourceFiles(dir)) {
      const relative = path.slice(yootunRoot.length)
      if ((EXEMPT_FILES as readonly string[]).includes(relative)) continue
      if (PLATFORM_PATTERN.test(readFileSync(path, 'utf8'))) offenders.push(relative)
    }
  }
  assert.deepEqual(offenders, [])
})

test('the catalog file stays a pure table: no branch statements', () => {
  const source = readFileSync(join(yootunRoot, 'plugins/dsh-im-bots/src/catalog.ts'), 'utf8')
  assert.ok(!source.includes('if ('), 'catalog.ts must not branch with if (')
  assert.ok(!source.includes('switch ('), 'catalog.ts must not branch with switch (')
})
