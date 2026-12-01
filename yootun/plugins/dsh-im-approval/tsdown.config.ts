import type { UserConfig } from 'tsdown'

export default {
  entry: ['src/index.ts'],
  outDir: 'lib',
  format: ['esm'],
  platform: 'node',
  target: 'es2024',
  // Types pulled in through `@deepseek-ai/dsh-user-approval/types` reach zod; its locale
  // `.d.cts` files are CommonJS declarations that the dts bundler cannot inline reliably.
  deps: {
    dts: { neverBundle: [/^zod(?:\/.*)?$/u] },
    onlyBundle: false,
  },
  clean: false,
  fixedExtension: false,
  dts: true,
} satisfies UserConfig
