import { defineConfig } from 'tsup'

export default defineConfig({
  // worker 单独入口输出为 dist/psd-worker.cjs，主进程按 sidecar 入口目录解析它。
  entry: { index: 'src/index.ts', 'psd-worker': 'src/domains/live2d/layers/psd-worker.ts' },
  format: ['cjs'],
  outDir: 'dist',
  outExtension: () => ({ js: '.cjs' }),
  platform: 'node',
  target: 'node22',
  sourcemap: true,
  clean: true,
  external: ['better-sqlite3', 'sqlite-vec'],
  noExternal: [
    '@agent2live/agent-runtime',
    '@agent2live/contracts',
    '@agent2live/logging',
    '@agent2live/providers'
  ]
})
