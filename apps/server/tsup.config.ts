import { defineConfig } from 'tsup'

export default defineConfig({
  // reporter 是独立进程入口，不依赖数据库或平台模块，保持单文件小体积。
  entry: {
    index: 'src/index.ts',
    'psd-worker': 'src/domains/live2d/layers/psd-worker.ts',
    'hook-reporter': 'src/hook-reporter.ts'
  },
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
    '@agent2live/sandbox-runtime',
    '@agent2live/contracts',
    '@agent2live/logging',
    '@agent2live/providers'
  ]
})
