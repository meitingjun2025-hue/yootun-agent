/**
 * yootun bundle client 组合测试（vitest，独立于官方 vitest scope）：client 插件
 * 入口带 React/JSX 与样式表导入，node --test 不承载；`node --test tests/*.test.ts`
 * 的宿主半组合测试不经过本配置。
 * 运行：`pnpm --filter @yootun/dsh-bundle-yootun test`（vitest 段）。
 */
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

const repoRoot = fileURLToPath(new URL('../../..', import.meta.url))
const primitivesSrc = `${repoRoot}/packages/client/ui-primitives/src`

export default defineConfig({
  resolve: {
    alias: [
      {
        // 复用创作台包的受控桶：只加载实际消费的原子件，避免 primitives 全量桶
        // （shiki/katex/markdown 运行时）拖进测试图。
        find: /^@deepseek-ai\/dsh-client-ui-primitives\/client$/u,
        replacement: fileURLToPath(new URL('../../plugins/dsh-creative-workbench/tests/primitives-shim.ts', import.meta.url)),
      },
      { find: '@deepseek-ai/dsh-client-ui-primitives/src', replacement: primitivesSrc },
    ],
  },
  test: {
    include: ['tests/client/**/*.test.ts'],
  },
})
