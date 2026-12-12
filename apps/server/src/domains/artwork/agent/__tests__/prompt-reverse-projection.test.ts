import { describe, expect, it } from 'vitest'
import type { PromptSpecV2 } from '@agent2live/contracts'
import {
  createPromptReverseProjection,
  projectPromptReverseSnapshot,
  type PromptReverseSnapshot
} from '../prompt-reverse-projection'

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
    } satisfies PromptSpecV2,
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
  return projectPromptReverseSnapshot(snapshot(overrides))
}

describe('prompt reverse projection', () => {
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

  it('binds the projection identity to the owning definition', () => {
    const projection = createPromptReverseProjection('artwork.prompt.reverse', '1.0.0')
    expect(projection.id).toBe('artwork.prompt.reverse')
    expect(projection.version).toBe('1.0.0')
    // 投影与定义同 id 才能让运行期按正确的定义归因上下文。
    expect(projection.project({ snapshot: snapshot(), steers: [], injected: [] }).length).toBeGreaterThan(0)
  })
})
