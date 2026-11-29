import { defineConfig } from '@playwright/test'

// 真实环境规格与默认 CI 分离；伪 Binder 会掩盖真实导出，配置层强制移除该开关。
// PSD2Live、黄金 PSD 与 Provider 凭据由进程环境透传，测试自身在 preflight 里校验并给出 BLOCKED。
delete process.env.AGENT2LIVE_FAKE_BINDER

export default defineConfig({
  testDir: './e2e',
  testMatch: /(?:real-providers|live2d-real-binder)\.spec\.ts$/,
  timeout: 1_800_000,
  expect: { timeout: 60_000 },
  fullyParallel: false,
  forbidOnly: true,
  retries: 0,
  workers: 1,
  reporter: [['list']],
  outputDir: 'test-results/real',
  use: { trace: 'off' }
})
