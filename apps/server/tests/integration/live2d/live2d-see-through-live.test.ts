import { describe, expect, it } from 'vitest'
import { seeThroughProviderConfigFromEnv } from '../../../src/domains/live2d/layers/see-through-provider'

const LIVE_SMOKE = process.env.AGENT2LIVE_LIVE_HF_SMOKE === '1'

/** 默认测试完全离线；只有显式设置 AGENT2LIVE_LIVE_HF_SMOKE=1 时才探测真实 Space。 */
describe.skipIf(!LIVE_SMOKE)('live hugging face see-through space', () => {
  it('serves the inference schema from the direct runtime host', async () => {
    const config = seeThroughProviderConfigFromEnv(process.env)
    const spaceUrl = config.hf?.spaceUrl
    if (spaceUrl === undefined) throw new Error('hugging face space is not configured')
    const response = await fetch(`${spaceUrl}/gradio_api/info`, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(30_000)
    })
    expect(response.ok).toBe(true)
    const body = (await response.json()) as { named_endpoints?: Record<string, unknown> }
    expect(Object.keys(body.named_endpoints ?? {})).toContain('/inference')
  }, 45_000)
})
