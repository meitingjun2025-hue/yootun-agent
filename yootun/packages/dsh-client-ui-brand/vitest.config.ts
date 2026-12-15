/**
 * 品牌前端 client 测试（jsdom，独立于官方 vitest scope）：
 * `pnpm --filter @yootun/dsh-client-ui-brand test`。
 */
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  resolve: {
    // 浏览器产物依赖模块加载器，jsdom 直接使用同一套插槽和渲染器源码。
    alias: ['slots', 'renderer'].map(name => ({
      find: `@deepseek-ai/dsh-client-ui-${name}/client`,
      replacement: fileURLToPath(new URL(`../../../packages/client/ui-${name}/src/client/index.ts`, import.meta.url)),
    })),
  },
  test: {
    environment: 'jsdom',
    include: ['tests/client/**/*.test.{ts,tsx}'],
  },
})
