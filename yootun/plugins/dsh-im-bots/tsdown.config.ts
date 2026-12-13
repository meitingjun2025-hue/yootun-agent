import type { UserConfig } from 'tsdown'

export default {
  entry: ['src/index.ts', 'src/admission.ts'],
  outDir: 'lib',
  format: ['esm'],
  platform: 'node',
  target: 'es2024',
  clean: false,
  fixedExtension: false,
  dts: true,
} satisfies UserConfig
