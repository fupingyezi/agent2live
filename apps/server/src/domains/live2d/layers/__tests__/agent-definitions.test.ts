import { describe, expect, it } from 'vitest'
import { live2dLayerAgentProposalSchema } from '@agent2live/contracts'
import { validateAgentDefinition } from '@agent2live/agent-runtime'
import {
  LAYER_OPTIMIZE_TOOL_IDS,
  LIVE2D_LAYER_AGENT_SKILL_ID,
  LIVE2D_LAYER_AGENT_SKILL_VERSION,
  LIVE2D_LAYERS_AGENT_DEFINITION_VERSION,
  LIVE2D_LAYERS_DECOMPOSE_ID,
  LIVE2D_LAYERS_IMPORT_PSD_ID,
  LIVE2D_LAYERS_OPTIMIZE_ID,
  LIVE2D_LAYERS_STATE_ID,
  LAYER_STATE_TOOL_IDS,
  isSupportedLive2DLayersDefinitionVersion,
  live2dLayerAgentDefinitions,
  live2dLayerOptimizeDefinition,
  live2dLayerStateDefinition
} from '../agent-definitions'
import { LAYER_VALIDATE_TOOL_ID } from '@agent2live/contracts'

function layerSnapshot(): Record<string, unknown> {
  return {
    projectVersionId: 'ver_1',
    documentId: 'doc_layers',
    documentKind: 'layers',
    intent: '修正边缘',
    selectionMaskAssetId: null,
    selectionLayerId: null,
    targetLayerIds: ['l_face'],
    baseRowVersion: 2,
    baseContentHash: 'a'.repeat(64),
    documents: { layers: { state: null } }
  }
}

describe('live2d layer optimize definition', () => {
  it('declares one single-agent definition with the layer tool allowlist', () => {
    expect(live2dLayerOptimizeDefinition).toMatchObject({
      id: LIVE2D_LAYERS_OPTIMIZE_ID,
      version: LIVE2D_LAYERS_AGENT_DEFINITION_VERSION,
      kind: 'single',
      outputSchema: live2dLayerAgentProposalSchema,
      proposalSchema: 'live2d-layer-agent-proposal/2',
      skills: [{ id: LIVE2D_LAYER_AGENT_SKILL_ID, version: LIVE2D_LAYER_AGENT_SKILL_VERSION }],
      skillsRequired: true,
      limits: { tokenBudget: 500_000, maxOutputTokens: 32_768 }
    })
    expect(validateAgentDefinition(live2dLayerOptimizeDefinition)).toEqual([])
    expect(live2dLayerOptimizeDefinition.allowedTools).toEqual([...LAYER_OPTIMIZE_TOOL_IDS])
    expect(live2dLayerOptimizeDefinition.allowedTools).toContain(LAYER_VALIDATE_TOOL_ID)
    expect('pipeline' in live2dLayerOptimizeDefinition).toBe(false)
    expect('allowedChildren' in live2dLayerOptimizeDefinition).toBe(false)
    expect(live2dLayerAgentDefinitions.map((definition) => definition.id)).toEqual([
      LIVE2D_LAYERS_IMPORT_PSD_ID,
      LIVE2D_LAYERS_DECOMPOSE_ID,
      LIVE2D_LAYERS_OPTIMIZE_ID,
      LIVE2D_LAYERS_STATE_ID
    ])
    expect(new Set(live2dLayerAgentDefinitions.map((definition) => definition.id)).size).toBe(4)
  })

  it('declares one single-agent layer state definition with board reference tools', () => {
    expect(live2dLayerStateDefinition).toMatchObject({
      id: LIVE2D_LAYERS_STATE_ID,
      kind: 'single',
      proposalSchema: 'live2d-layer-state/1',
      ambiguityHandling: 'fail_with_questions'
    })
    expect(live2dLayerStateDefinition.allowedTools).toEqual([...LAYER_STATE_TOOL_IDS])
    expect(live2dLayerStateDefinition.systemPrompt).toContain('results')
    expect(live2dLayerStateDefinition.systemPrompt).toContain('add_layer_state')
    expect(live2dLayerStateDefinition.systemPrompt).not.toContain('proposals')
    expect(live2dLayerStateDefinition.systemPrompt).toContain('User-facing fields')
    expect(live2dLayerStateDefinition.systemPrompt).toContain('Never expose internal implementation details')
    expect(validateAgentDefinition(live2dLayerStateDefinition)).toEqual([])
  })

  it('describes tool-based self-checking rather than a fixed script or verifier gate', () => {
    expect(live2dLayerOptimizeDefinition.systemPrompt).toContain('layer.validate')
    expect(live2dLayerOptimizeDefinition.systemPrompt).toContain('layer.preview')
    expect(live2dLayerOptimizeDefinition.systemPrompt).toContain('layer.split_by_occlusion')
    expect(live2dLayerOptimizeDefinition.systemPrompt).not.toContain('live2d-layer-script/3')
    expect(live2dLayerOptimizeDefinition.systemPrompt).not.toContain('verification/1')
    expect(live2dLayerOptimizeDefinition.systemPrompt).toContain('User-facing fields')
    expect(live2dLayerOptimizeDefinition.systemPrompt).toContain('Lead with the outcome')
  })
})

describe('layer definition versions', () => {
  it('recognizes only the current layer definition version', () => {
    expect(isSupportedLive2DLayersDefinitionVersion(LIVE2D_LAYERS_AGENT_DEFINITION_VERSION)).toBe(true)
    expect(isSupportedLive2DLayersDefinitionVersion('7.2.0')).toBe(false)
    expect(isSupportedLive2DLayersDefinitionVersion('7.3.0')).toBe(false)
  })
})

describe('layer optimize projection', () => {
  it('projects the frozen snapshot and pinned constraints', () => {
    const sections = live2dLayerOptimizeDefinition.projection!.project({
      steers: [],
      injected: [],
      snapshot: {
        ...layerSnapshot(),
        pinnedConstraints: [
          {
            editRunId: 'edit_1',
            intent: '上一轮',
            targetLayerIds: ['l_face'],
            selectionMaskAssetId: null,
            summary: '保留发丝边界'
          }
        ]
      }
    })
    expect(sections.map((section) => section.id)).toEqual(['layers', 'pinned', 'samples', 'task'])
    const task = sections.find((section) => section.id === 'task')?.text ?? ''
    expect(task).toContain('intent=修正边缘')
    expect(task).toContain('targetLayerIds=l_face')
    const pinned = sections.find((section) => section.id === 'pinned')?.text ?? ''
    expect(pinned).toContain('保留发丝边界')
    expect(pinned).toContain('edit_1')
  })

  it('projects only cut path presence and target layer, never coordinates', () => {
    const cutPath = {
      targetLayerId: 'l_face',
      points: [
        { x: 1, y: 1 },
        { x: 2, y: 2 }
      ],
      frontPoint: { x: 1, y: 2 }
    }
    const sections = live2dLayerOptimizeDefinition.projection!.project({
      steers: [],
      injected: [],
      snapshot: { ...layerSnapshot(), cutPath }
    })
    const task = sections.find((section) => section.id === 'task')?.text ?? ''
    expect(task).toContain('cutPath=user-provided targetLayerId=l_face')
    expect(task).not.toContain('frontPoint')
    expect(task).not.toContain('points=')
    expect(task).not.toContain('1,1')
  })
})
