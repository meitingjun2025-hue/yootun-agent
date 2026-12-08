import type { UserConfig } from 'tsdown'

export default {
  entry: ['src/index.ts'],
  outDir: 'lib',
  format: ['esm'],
  platform: 'node',
  target: 'es2024',
  deps: {
    dts: { neverBundle: [/^zod(?:\/.*)?$/u] },
    onlyBundle: false,
  },
  clean: false,
  fixedExtension: false,
  dts: true,
} satisfies UserConfig
