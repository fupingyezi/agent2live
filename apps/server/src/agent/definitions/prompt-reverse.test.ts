import { describe, expect, it } from 'vitest'
import { promptReverseOutputSchema } from '@agent2live/contracts'
import { validateAgentDefinition } from '@agent2live/agent-runtime'
import { promptReverseAgentDefinition, type PromptReverseSnapshot } from './prompt-reverse'

const assetA = 'ast_01J00000000000000000000000'
const assetB = 'ast_01J00000000000000000000001'

function snapshot(overrides: Partial<PromptReverseSnapshot> = {}): PromptReverseSnapshot {
  return {
    base: {
      schemaVersion: 'prompt-spec/2',
      fullPrompt: '',
      lockAll: false,
      sourceRequirements: [],
      materialRefs: [
        { assetId: assetA, role: 'identity_reference', note: '', weight: 1, locked: false },
        { assetId: assetB, role: 'style_reference', note: '风格参考', weight: 1, locked: false }
      ],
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
    brief: null,
    maxImages: 8,
    maxPromptChars: 20_000,
    ...overrides
  }
}

function project(overrides: Partial<PromptReverseSnapshot> = {}) {
  return promptReverseAgentDefinition.projection!.project({
    snapshot: snapshot(overrides),
    steers: [],
    injected: []
  })
}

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
          weight: 1.2,
          confidence: 0.8,
          evidence: [{ assetId: assetA }],
          priority: 0,
          requirementRefs: ['req_1'],
          materialRefs: [assetA]
        }
      ],
      negativeBlocks: [
        {
          id: 'negative.avoid',
          source: 'vision-model',
          locked: false,
          category: 'negative',
          label: '避免项',
          text: '避免写实皮肤',
          weight: 1,
          confidence: 0.8,
          evidence: [],
          priority: 0,
          requirementRefs: [],
          materialRefs: []
        }
      ],
      warnings: []
    }
    expect(promptReverseOutputSchema.safeParse(sample).success).toBe(true)
    expect(promptReverseAgentDefinition.outputSchema.safeParse(sample).success).toBe(true)
  })

  it('renders requirements, material markers and the mock envelope', () => {
    const sections = project({ mockProtocol: true })
    const requirements = sections.find((section) => section.id === 'requirements')
    expect(requirements?.text).toContain('[must] req_1: 银白长发')
    const materials = sections.find((section) => section.kind === 'sampled')
    expect(materials?.text).toContain(`assetId=${assetA}`)
    expect(materials?.text).toContain('role=identity_reference')
    expect(materials?.media).toEqual([
      { assetId: assetA, mimeType: 'image/png' },
      { assetId: assetB, mimeType: 'image/png' }
    ])
    const mock = sections.find((section) => section.id === 'mock-protocol')
    expect(mock?.text).toContain('AGENT2LIVE_MOCK_INPUT=')
  })

  it('samples only maxImages references', () => {
    const materials = project({ maxImages: 1 }).find((section) => section.kind === 'sampled')
    expect(materials?.media).toEqual([{ assetId: assetA, mimeType: 'image/png' }])
    expect(materials?.text).toContain('1 more reference image(s) omitted by the model limit')
  })

  it('rejects a rendered prompt beyond maxPromptChars', () => {
    expect(() => project({ maxPromptChars: 64 })).toThrow(
      expect.objectContaining({
        code: 'PROMPT_LENGTH_EXCEEDS_LIMIT',
        details: expect.objectContaining({ limit: 64 })
      })
    )
  })
})
