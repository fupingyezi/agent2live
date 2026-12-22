import { describe, expect, it } from 'vitest'
import { createLive2DRigDocumentState, live2dRigAgentProposalSchema } from '@agent2live/contracts'
import { validateAgentDefinition } from '@agent2live/agent-runtime'
import {
  LIVE2D_RIG_AGENT_DEFINITION_VERSION,
  LIVE2D_RIG_OPTIMIZE_ID,
  RIG_OPTIMIZE_TOOL_IDS,
  live2dRigAgentDefinitions,
  live2dRigOptimizeDefinition
} from '../agent-definitions'
import { RIG_VALIDATE_TOOL_ID } from '../agent-tools'
import { createPsd2LiveRigPreview } from '../preview-adapter'

function rigSnapshot(): Record<string, unknown> {
  const state = createLive2DRigDocumentState()
  return {
    projectVersionId: 'ver_1',
    documentId: 'doc_rig',
    documentKind: 'rig',
    intent: '调整眨眼',
    targetPartIds: ['part_eyes'],
    baseRowVersion: 2,
    baseContentHash: 'b'.repeat(64),
    documents: { rig: { state }, layers: { state: null } }
  }
}

describe('live2d rig optimize definition', () => {
  it('declares one single-agent definition with read, validate and preview tools', () => {
    expect(live2dRigOptimizeDefinition).toMatchObject({
      id: LIVE2D_RIG_OPTIMIZE_ID,
      version: LIVE2D_RIG_AGENT_DEFINITION_VERSION,
      kind: 'single',
      outputSchema: live2dRigAgentProposalSchema,
      proposalSchema: 'live2d-rig-agent-proposal/1',
      limits: { tokenBudget: 500_000, maxOutputTokens: 32_768 }
    })
    expect(validateAgentDefinition(live2dRigOptimizeDefinition)).toEqual([])
    expect(live2dRigOptimizeDefinition.allowedTools).toEqual([...RIG_OPTIMIZE_TOOL_IDS])
    expect(live2dRigOptimizeDefinition.allowedTools).toContain(RIG_VALIDATE_TOOL_ID)
    expect(live2dRigOptimizeDefinition.mcpServers).toEqual(['psd2live', 'a2l-utilities'])
    expect('pipeline' in live2dRigOptimizeDefinition).toBe(false)
    expect('allowedChildren' in live2dRigOptimizeDefinition).toBe(false)
    expect(live2dRigAgentDefinitions.map((definition) => definition.id)).toEqual([LIVE2D_RIG_OPTIMIZE_ID])
  })

  it('describes tool-based self-checking and binder-state restrictions', () => {
    expect(live2dRigOptimizeDefinition.systemPrompt).toContain('bind_mesh')
    expect(live2dRigOptimizeDefinition.systemPrompt).toContain('rig.validate')
    expect(live2dRigOptimizeDefinition.systemPrompt).toContain('rig.preview_proposals')
    expect(live2dRigOptimizeDefinition.systemPrompt).toContain('set_binder_state')
    expect(live2dRigOptimizeDefinition.systemPrompt).toContain('rootCause')
    expect(live2dRigOptimizeDefinition.systemPrompt).not.toContain('live2d-rig-edit/1')
    expect(live2dRigOptimizeDefinition.systemPrompt).not.toContain('verification/1')
    expect(live2dRigOptimizeDefinition.systemPrompt).toContain('User-facing fields')
    expect(live2dRigOptimizeDefinition.systemPrompt).toContain('Never expose internal implementation details')
  })

  it('projects the frozen rig snapshot and target parts', () => {
    const sections = live2dRigOptimizeDefinition.projection!.project({
      steers: [],
      injected: [],
      snapshot: rigSnapshot()
    })
    expect(sections.map((section) => section.id)).toEqual(['task', 'rig', 'layers'])
    const task = sections.find((section) => section.id === 'task')?.text ?? ''
    expect(task).toContain('intent=调整眨眼')
    expect(task).toContain('targetPartIds=part_eyes')
  })

  it('reports an unavailable worker instead of advertising preview support', async () => {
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
      reason: 'startup_failed'
    })
  })
})
