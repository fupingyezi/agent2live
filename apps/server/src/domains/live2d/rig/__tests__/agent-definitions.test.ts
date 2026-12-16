import { describe, expect, it } from 'vitest'
import { live2dRigOptimizeDefinition } from '../agent-definitions'
import { createPsd2LiveRigPreview } from '../preview-adapter'

describe('rig agent prompts', () => {
  it('requires a user-facing summary in the coordinator output', () => {
    expect(live2dRigOptimizeDefinition.systemPolicy).toContain('Simplified Chinese (zh-CN)')
    expect(live2dRigOptimizeDefinition.systemPolicy).toContain('evidence.summary')
    expect(live2dRigOptimizeDefinition.systemPolicy).toContain('rootCause')
  })

  it('reports the production PSD2Live preview capability as unavailable', async () => {
    const adapter = createPsd2LiveRigPreview({
      documents: { listVersionDocuments: () => [] },
      psdAssets: { get: () => ({ sha256: '0'.repeat(64) }) },
      blobs: { openRead: () => new ReadableStream() },
      assets: { ingestGenerated: async () => ({ asset: { id: 'unused' } }) },
      workers: {
        ensure: async () => {
          throw new Error('unused')
        }
      },
      workRoot: '/tmp/unused'
    } as never)
    await expect(adapter.availability?.()).resolves.toEqual({
      available: false,
      reason: 'preview_unsupported'
    })
  })
})
