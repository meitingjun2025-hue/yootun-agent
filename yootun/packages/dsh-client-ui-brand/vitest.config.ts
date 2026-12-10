/**
 * 品牌前端 client 测试（jsdom，独立于官方 vitest scope）：
 * `pnpm --filter @yootun/dsh-client-ui-brand test`。
 */
import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    environment: 'jsdom',
    include: ['tests/client/**/*.test.{ts,tsx}'],
  },
})
