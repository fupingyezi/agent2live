import { defineConfig } from '@playwright/test'

// 伪 Binder 只在显式提供黄金模型目录时启用；缺失时由 Live2D 集成链在 setup 阶段失败。
const goldenModelDir = process.env.AGENT2LIVE_GOLDEN_MODEL_DIR?.trim()
if (goldenModelDir) {
  process.env.AGENT2LIVE_GOLDEN_MODEL_DIR = goldenModelDir
  process.env.AGENT2LIVE_FAKE_BINDER = '1'
}

export default defineConfig({
  testDir: './e2e',
  testMatch:
    /(?:^|[\\/])(?:agent-chat-history|agent-management|electron-shell|external-task-hook|live2d-render|live2d-shell|live2d-ui|live2d-workbench|packaged-data|pet-shell|studio-shell|workbench|providers|ui-evidence|golden-chain|sse-replay)\.spec\.ts$/,
  timeout: 90_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  forbidOnly: true,
  retries: 0,
  workers: 1,
  reporter: [['list']],
  outputDir: 'test-results',
  snapshotPathTemplate: 'e2e/visual-baselines/{arg}{ext}',
  use: { trace: 'retain-on-failure', reducedMotion: 'reduce' }
})
