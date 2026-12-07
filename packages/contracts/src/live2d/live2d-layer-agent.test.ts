import { describe, expect, it } from 'vitest'
import { live2dLayerAgentProposalSchema } from './live2d-layer-agent'

describe('live2d layer agent proposal', () => {
  it('accepts an explicitly blocked result with no operations', () => {
    const parsed = live2dLayerAgentProposalSchema.safeParse({
      intent: '拆分前裙和后裙',
      operations: [],
      evidence: {
        summary: '脚本未能生成合法像素产物，没有可应用的改动。',
        previewAssetIds: []
      }
    })

    expect(parsed.success).toBe(true)
  })
})
