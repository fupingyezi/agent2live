import { describe, expect, it } from 'vitest'
import { promptReverseOutputSchema } from '@agent2live/contracts'
import { validateAgentDefinition } from '@agent2live/agent-runtime'
import { promptReverseAgentDefinition } from './prompt-reverse'

const assetId = 'ast_01J00000000000000000000000'

describe('promptReverseAgentDefinition', () => {
  it('is a valid model definition', () => {
    expect(validateAgentDefinition(promptReverseAgentDefinition)).toEqual([])
    expect(promptReverseAgentDefinition.executionMode).toBe('model')
  })

  it('pins the proposal schema separately from the definition id', () => {
    expect(promptReverseAgentDefinition.proposalSchema).toBe('prompt-reverse-proposal/1')
    expect(promptReverseAgentDefinition.proposalSchema).not.toBe(promptReverseAgentDefinition.id)
  })

  it('uses the reverse output schema for final output', () => {
    const sample = {
      blocks: [
        {
          id: 'subject.identity',
          source: 'vision-model',
          locked: false,
          category: 'subject',
          label: '人物',
          text: '银发少女',
          weight: 1,
          confidence: 0.8,
          evidence: [{ assetId }],
          priority: 0,
          requirementRefs: [],
          materialRefs: [assetId]
        }
      ],
      negativeBlocks: [],
      warnings: []
    }
    expect(promptReverseOutputSchema.safeParse(sample).success).toBe(true)
    expect(promptReverseAgentDefinition.outputSchema.safeParse(sample).success).toBe(true)
  })

  it('projects a snapshot into summary and sampled sections', () => {
    const projection = promptReverseAgentDefinition.projection!
    const sections = projection.project({
      snapshot: {
        base: {
          schemaVersion: 'prompt-spec/2',
          fullPrompt: '',
          lockAll: false,
          sourceRequirements: [],
          materialRefs: [{ assetId, role: 'identity_reference', note: '', weight: 1, locked: false }],
          blocks: [],
          negativeBlocks: [],
          constraints: {
            canvas: { width: 1024, height: 1792 },
            background: 'transparent',
            aspect: 'portrait'
          }
        },
        submission: {
          id: 'pin_1',
          artProjectId: 'artp_1',
          draftId: 'pd_1',
          revision: 1,
          characterBriefVersionId: null,
          globalNotes: '蓝发',
          requirements: [{ id: 'req_1', strength: 'must', text: '银白长发' }],
          materials: []
        },
        brief: null
      },
      steers: [],
      injected: []
    })
    expect(sections.map((section) => section.id)).toContain('requirements')
    const sampled = sections.find((section) => section.kind === 'sampled')
    expect(sampled?.media?.[0]?.assetId).toBe(assetId)
  })
})
