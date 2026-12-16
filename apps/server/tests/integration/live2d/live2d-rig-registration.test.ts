import { describe, expect, it } from 'vitest'
import {
  createLive2DRigDocumentState,
  live2dLayerDocumentStateSchema,
  live2dRigDocumentStateSchema,
  type Live2DRigDocumentState
} from '@agent2live/contracts'
import { toolSpecOfHandle, validateAgentDefinition } from '@agent2live/agent-runtime'
import {
  LIVE2D_RIG_ANALYZE_ID,
  LIVE2D_RIG_AGENT_DEFINITION_VERSION,
  LIVE2D_RIG_EDIT_ID,
  LIVE2D_RIG_OPTIMIZE_ID,
  LIVE2D_RIG_VERIFY_ID,
  live2dRigAnalyzeDefinition,
  live2dRigEditDefinition,
  live2dRigOptimizeDefinition,
  live2dRigVerifyDefinition
} from '../../../src/domains/live2d/rig/agent-definitions'
import {
  LIVE2D_RIG_OPTIMIZE_ID as REGISTERED_RIG_OPTIMIZE_ID,
  live2dRigAgentDefinitions
} from '../../../src/domains/live2d/rig/agent-definitions'
import {
  RIG_PREVIEW_PROPOSALS_TOOL_ID,
  RIG_READ_STATE_TOOL_ID,
  createRigAgentToolHandles
} from '../../../src/domains/live2d/rig/agent-tools'
import type { RigPreviewAdapter } from '../../../src/domains/live2d/rig/preview-adapter'
import type { RequestIds } from '../../../src/platform/services/request-ids'
import { createTestApp, type TestApp } from '../../helpers/app'
import { png } from '../../helpers/files'
import { seedLive2DM0, type Live2DM0Seed } from '../../helpers/seed-live2d-m0'

const IDS: RequestIds = { requestId: 'rig-registration', traceId: 'rig-registration' }

const PREVIEW: RigPreviewAdapter = {
  async render() {
    return { beforeAssetIds: [], afterAssetIds: [], previewUrls: [] }
  }
}

interface RigFixture {
  ctx: TestApp
  seed: Live2DM0Seed
  rigDocumentId: string
  layerDocumentId: string
  state: Live2DRigDocumentState
  targetPartIds: string[]
}

async function rigFixture(): Promise<RigFixture> {
  const ctx = await createTestApp()
  const seed = await seedLive2DM0(ctx)
  const upload = async (color: { r: number; g: number; b: number }, name: string) => {
    const result = await ctx.services.assets.ingestUpload({
      bytes: await png(64, 96, color),
      declaredMime: 'image/png',
      originalName: name,
      requestId: IDS.requestId,
      traceId: IDS.traceId
    })
    return result.asset.id
  }
  const body = await upload({ r: 20, g: 30, b: 40 }, 'body.png')
  const face = await upload({ r: 220, g: 190, b: 170 }, 'face.png')
  const eyes = await upload({ r: 70, g: 120, b: 210 }, 'eyes.png')
  const psd = await upload({ r: 250, g: 20, b: 20 }, 'binding-ready.png')
  const layers = live2dLayerDocumentStateSchema.parse({
    schema: 'live2d-layer-document/1',
    sourceKind: 'psd_import',
    width: 320,
    height: 480,
    bindingReadyPsdAssetId: psd,
    items: [
      ['l_body', 'body', body],
      ['l_face', 'face', face],
      ['l_eyes', 'eyes', eyes]
    ].map(([id, role, previewAssetId]) => ({
      id,
      name: id,
      role,
      bbox: [0, 0, 320, 480],
      visible: true,
      opacity: 1,
      blendMode: 'normal',
      previewAssetId,
      locked: false
    })),
    validation: { passed: true, blockers: [], warnings: [] }
  })
  const layerDocument = ctx.services.live2dDocuments.get(seed.documentIds.layers)
  const updatedLayers = ctx.services.live2dDocuments.applyEdit(
    layerDocument.id,
    { state: layers, source: 'manual', editRunId: null },
    layerDocument.rowVersion,
    IDS
  )
  const state = live2dRigDocumentStateSchema.parse({
    ...createLive2DRigDocumentState(),
    sourceLayerContentHash: updatedLayers.contentHash,
    needsRebind: false,
    parameters: [{ id: 'p_eye_l', min: 0, max: 1, defaultValue: 1 }],
    parts: [
      { id: 'part_head', layerIds: ['l_body', 'l_face'], parentId: null },
      { id: 'part_eyes', layerIds: ['l_eyes'], parentId: 'part_head' }
    ]
  })
  const rigDocument = ctx.services.live2dDocuments.get(seed.documentIds.rig)
  const updatedRig = ctx.services.live2dDocuments.applyEdit(
    rigDocument.id,
    { state, source: 'manual', editRunId: null },
    rigDocument.rowVersion,
    IDS
  )
  return {
    ctx,
    seed,
    rigDocumentId: updatedRig.id,
    layerDocumentId: updatedLayers.id,
    state,
    targetPartIds: ['part_eyes']
  }
}

function handles(fixture: RigFixture) {
  return createRigAgentToolHandles({
    documents: fixture.ctx.services.live2dDocuments,
    assets: fixture.ctx.services.assets,
    previews: PREVIEW
  })
}

describe('live2d rig agent registration', () => {
  it('validates the coordinator and child definitions', () => {
    expect(live2dRigOptimizeDefinition).toMatchObject({
      id: LIVE2D_RIG_OPTIMIZE_ID,
      version: LIVE2D_RIG_AGENT_DEFINITION_VERSION,
      kind: 'coordinator',
      proposalSchema: 'live2d-rig-agent-proposal/1'
    })
    expect(validateAgentDefinition(live2dRigOptimizeDefinition)).toEqual([])
    const orchestration = live2dRigOptimizeDefinition.orchestration
    expect(orchestration).toBeDefined()
    expect(orchestration!.allowedChildDefinitionIds).toEqual([
      LIVE2D_RIG_ANALYZE_ID,
      LIVE2D_RIG_EDIT_ID,
      LIVE2D_RIG_VERIFY_ID
    ])
    expect(orchestration!.maxDepth).toBeLessThanOrEqual(3)
    expect(orchestration!.maxNodes).toBeLessThanOrEqual(10)
    expect(orchestration!.maxConcurrentReadOnly).toBeLessThanOrEqual(2)
    expect(live2dRigOptimizeDefinition.limits.tokenBudget).toBeDefined()
    expect(live2dRigOptimizeDefinition.allowedTools).toContain('orchestration.dispatch')

    for (const definition of [
      live2dRigAnalyzeDefinition,
      live2dRigEditDefinition,
      live2dRigVerifyDefinition
    ]) {
      expect(definition.version).toBe(LIVE2D_RIG_AGENT_DEFINITION_VERSION)
      expect(definition.orchestration).toBeUndefined()
      expect(definition.childFailurePolicy).toBeUndefined()
      expect(validateAgentDefinition(definition)).toEqual([])
    }
    expect(
      [live2dRigAnalyzeDefinition, live2dRigEditDefinition, live2dRigVerifyDefinition].map(
        (definition) => definition.id
      )
    ).toEqual([LIVE2D_RIG_ANALYZE_ID, LIVE2D_RIG_EDIT_ID, LIVE2D_RIG_VERIFY_ID])
  })

  it('exposes read and preview tools to children but never an apply tool', () => {
    const allTools = live2dRigAgentDefinitions.flatMap((definition) => [...definition.allowedTools])
    expect(allTools).toContain(RIG_READ_STATE_TOOL_ID)
    expect(allTools).toContain(RIG_PREVIEW_PROPOSALS_TOOL_ID)
    expect(allTools).not.toContain('rig.apply_operations')
    expect(allTools.some((toolId) => toolId.includes('apply') || toolId.includes('accept'))).toBe(false)
    expect(live2dRigAnalyzeDefinition.allowedTools).toEqual(
      expect.arrayContaining([RIG_READ_STATE_TOOL_ID, RIG_PREVIEW_PROPOSALS_TOOL_ID])
    )
    expect(live2dRigEditDefinition.allowedTools).toEqual(
      expect.arrayContaining([RIG_READ_STATE_TOOL_ID, RIG_PREVIEW_PROPOSALS_TOOL_ID])
    )
    expect(live2dRigVerifyDefinition.allowedTools).toEqual(
      expect.arrayContaining([RIG_READ_STATE_TOOL_ID, RIG_PREVIEW_PROPOSALS_TOOL_ID])
    )
    expect(live2dRigAgentDefinitions).toHaveLength(4)
    expect(new Set(live2dRigAgentDefinitions.map((definition) => definition.id)).size).toBe(4)
    expect(REGISTERED_RIG_OPTIMIZE_ID).toBe(LIVE2D_RIG_OPTIMIZE_ID)
  })

  it('registers rig tools with a read-only scope bound to the rig document', async () => {
    const fixture = await rigFixture()
    try {
      const read = handles(fixture).find((handle) => handle.id === RIG_READ_STATE_TOOL_ID)!
      const preview = handles(fixture).find((handle) => handle.id === RIG_PREVIEW_PROPOSALS_TOOL_ID)!
      const readSpec = toolSpecOfHandle(read)!
      const previewSpec = toolSpecOfHandle(preview)!
      expect(readSpec).toMatchObject({
        id: RIG_READ_STATE_TOOL_ID,
        sideEffect: 'read',
        approval: 'never',
        scope: { kinds: ['live2dDocument'], requiresBase: true }
      })
      expect(previewSpec).toMatchObject({
        id: RIG_PREVIEW_PROPOSALS_TOOL_ID,
        sideEffect: 'read',
        approval: 'never',
        scope: { kinds: ['live2dDocument'], requiresBase: true }
      })

      const rigScope = { kind: 'live2dDocument', id: fixture.rigDocumentId }
      const rigDocument = fixture.ctx.services.live2dDocuments.get(fixture.rigDocumentId)
      await expect(
        readSpec.scope!.resolveBinding(
          { documentId: fixture.rigDocumentId },
          { run: { id: 'arun_scope', scope: rigScope } }
        )
      ).resolves.toEqual({
        rootScope: rigScope,
        resource: {
          kind: 'live2dDocument',
          id: fixture.rigDocumentId,
          baseHash: rigDocument.contentHash
        }
      })

      await expect(
        readSpec.scope!.resolveBinding(
          { documentId: fixture.layerDocumentId },
          { run: { id: 'arun_scope', scope: rigScope } }
        )
      ).rejects.toThrow(/documentId/)
      await expect(
        readSpec.scope!.resolveBinding(
          { documentId: fixture.rigDocumentId },
          {
            run: {
              id: 'arun_scope',
              scope: { kind: 'live2dDocument', id: fixture.seed.documentIds.layers }
            }
          }
        )
      ).rejects.toThrow(/rig/)
      await expect(
        readSpec.scope!.resolveBinding(
          { documentId: fixture.seed.documentIds.layers },
          {
            run: {
              id: 'arun_scope',
              scope: { kind: 'live2dDocument', id: fixture.seed.documentIds.layers }
            }
          }
        )
      ).rejects.toThrow(/rig/)

      const operations = [{ type: 'set_part', partId: 'part_eyes', layerIds: ['l_foreign'] }]
      await expect(
        previewSpec.scope!.resolveBinding(
          { documentId: fixture.rigDocumentId, operations },
          { run: { id: 'arun_scope', scope: rigScope } }
        )
      ).rejects.toThrow(/layer/)
      await expect(
        previewSpec.scope!.resolveBinding(
          {
            documentId: fixture.rigDocumentId,
            operations: [{ type: 'set_binder_state', needsRebind: false }]
          },
          { run: { id: 'arun_scope', scope: rigScope } }
        )
      ).rejects.toThrow(/binding/)
      await expect(
        previewSpec.scope!.resolveBinding(
          {
            documentId: fixture.rigDocumentId,
            operations: [{ type: 'set_parameter', parameterId: 'p_eye_l', defaultValue: 0.5 }]
          },
          { run: { id: 'arun_scope', scope: rigScope } }
        )
      ).resolves.toMatchObject({
        rootScope: rigScope,
        resource: { kind: 'live2dDocument', id: fixture.rigDocumentId }
      })
    } finally {
      await fixture.ctx.close()
    }
  })

  it('shares one harness with layer and preparation definitions', async () => {
    const fixture = await rigFixture()
    try {
      const harness = fixture.ctx.services.agent.harness
      for (const definition of [
        ['live2d.preparation.audit.model', '1.0.0'],
        ['live2d.layers.optimize', '1.0.0'],
        [LIVE2D_RIG_OPTIMIZE_ID, LIVE2D_RIG_AGENT_DEFINITION_VERSION]
      ] as const) {
        const error = await harness
          .createRun({
            definitionId: definition[0],
            definitionVersion: definition[1],
            scope: { kind: 'live2dDocument', id: fixture.rigDocumentId },
            context: {},
            provider: { connectionId: 'pc_registration', modelId: 'model-registration' },
            idempotencyKey: `rig-registration:${definition[0]}`
          })
          .then(
            () => null,
            (caught: unknown) => caught as { code?: unknown }
          )
        expect(error).not.toBeNull()
        expect(error?.code).not.toBe('AGENT_DEFINITION_NOT_FOUND')
      }
    } finally {
      await fixture.ctx.close()
    }
  })
})
