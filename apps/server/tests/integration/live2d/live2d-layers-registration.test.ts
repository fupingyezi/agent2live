import { describe, expect, it, vi } from 'vitest'
import { hashCanonical } from '@agent2live/contracts'
import {
  createDefaultPolicyEngine,
  toolSpecOf,
  toolSpecOfHandle,
  validateAgentDefinition,
  type ToolHandle
} from '@agent2live/agent-runtime'
import {
  LIVE2D_LAYERS_DECOMPOSE_ID,
  LIVE2D_LAYERS_DECOMPOSE_PROPOSAL_SCHEMA,
  LIVE2D_LAYERS_AGENT_DEFINITION_VERSION,
  LIVE2D_LAYERS_IMPORT_PSD_ID,
  layersDecomposeInput,
  live2dLayerDecomposeDefinition,
  live2dLayerAgentDefinitions
} from '../../../src/domains/live2d/layers/agent-definitions'
import {
  LAYERS_DECOMPOSE_TOOL_ID,
  layersDecomposeInputSchema,
  createLayerImportToolHandles
} from '../../../src/domains/live2d/layers/import-tools'
import { createLive2DHostDomain } from '../../../src/domains/live2d/agent-domain'
import { parsePsdBytes } from '../../../src/domains/live2d/layers/psd-parser'
import type { RequestIds } from '../../../src/platform/services/request-ids'
import { createTestApp, type TestApp } from '../../helpers/app'
import { png } from '../../helpers/files'
import { seedLive2DM0, type Live2DM0Seed } from '../../helpers/seed-live2d-m0'

const IDS: RequestIds = { requestId: 'live2d-layers-registration', traceId: 'live2d-layers-registration' }

const CONSENT_HASH = 'd'.repeat(64)

interface RegistrationFixture {
  ctx: TestApp
  seed: Live2DM0Seed
  preparationId: string
  layerReadyArtAssetId: string
}

async function fixture(): Promise<RegistrationFixture> {
  const ctx = await createTestApp({
    psdParse: async ({ bytes, limits }) => parsePsdBytes({ bytes, limits }),
    seeThrough: { modes: ['private_worker', 'hf_space'] }
  })
  const seed = await seedLive2DM0(ctx)
  const bytes = await png(320, 480, { r: 30, g: 60, b: 90 })
  const uploaded = await ctx.services.assets.ingestUpload({
    bytes,
    declaredMime: 'image/png',
    originalName: 'layer-ready.png',
    requestId: IDS.requestId,
    traceId: IDS.traceId
  })
  const preparation = ctx.services.live2dDocuments.get(seed.documentIds.preparation)
  ctx.services.live2dDocuments.applyEdit(
    preparation.id,
    {
      state: { ...preparation.state, layerReadyArtAssetId: uploaded.asset.id },
      source: 'manual',
      editRunId: null
    },
    preparation.rowVersion,
    IDS
  )
  return {
    ctx,
    seed,
    preparationId: preparation.id,
    layerReadyArtAssetId: uploaded.asset.id
  }
}

function layerTools(ctx: TestApp): readonly ToolHandle[] {
  return createLayerImportToolHandles({
    documents: ctx.services.live2dDocuments,
    psdAssets: ctx.services.live2dPsdAssets,
    importPsd: vi.fn(async () => ({})),
    decompose: async () => {
      throw new Error('layers.decompose is not executed in registration tests')
    }
  })
}

function decomposeTool(ctx: TestApp): ToolHandle {
  const handle = layerTools(ctx).find((tool) => tool.id === LAYERS_DECOMPOSE_TOOL_ID)
  if (!handle) throw new Error('layers.decompose tool is not registered')
  return handle
}

function validInput(seed: Live2DM0Seed, preparationId: string, layerReadyArtAssetId: string) {
  return {
    documentId: seed.documentIds.layers,
    preparationDocumentId: preparationId,
    layerReadyArtAssetId,
    providerMode: 'private_worker' as const
  }
}

async function rejectionMessage(run: Promise<unknown>): Promise<string> {
  try {
    await run
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
  throw new Error('expected the call to reject')
}

describe('live2d layers decomposition registration', () => {
  it('registers the external decompose tool without per-call approval', async () => {
    const { ctx, seed, preparationId, layerReadyArtAssetId } = await fixture()
    try {
      const tool = decomposeTool(ctx)
      const spec = toolSpecOfHandle(tool)
      expect(spec).toMatchObject({
        id: LAYERS_DECOMPOSE_TOOL_ID,
        version: '1.0.0',
        sideEffect: 'external',
        approval: 'never',
        concurrency: 'exclusive',
        scope: { kinds: ['live2dDocument'], requiresBase: true }
      })
      expect(spec!.timeoutMs).toBeGreaterThan(0)
      expect(toolSpecOf(spec!).parametersJson).toMatchObject({
        type: 'object',
        properties: {
          documentId: { type: 'string' },
          providerMode: { enum: ['private_worker', 'hf_space'] }
        },
        required: expect.arrayContaining(['documentId', 'preparationDocumentId'])
      })

      const layersScope = { kind: 'live2dDocument', id: seed.documentIds.layers }
      const binding = await spec!.scope!.resolveBinding(
        validInput(seed, preparationId, layerReadyArtAssetId),
        { run: { id: 'arun_scope', scope: layersScope } }
      )
      const document = ctx.services.live2dDocuments.get(seed.documentIds.layers)
      expect(binding).toEqual({
        rootScope: layersScope,
        resource: { kind: 'live2dDocument', id: document.id, baseHash: document.contentHash }
      })

      const decision = createDefaultPolicyEngine().decide({
        run: {
          id: 'arun_scope',
          scope: layersScope,
          baseHashes: { live2dDocument: document.contentHash }
        },
        tool: {
          id: tool.id,
          sideEffect: spec!.sideEffect,
          approval: spec!.approval,
          proof: spec!.proof ?? 'none',
          ...(spec!.scope === undefined ? {} : { scope: spec!.scope })
        },
        binding,
        definition: live2dLayerDecomposeDefinition
      })
      expect(decision).toEqual({ outcome: 'allow', rule: 'DEFAULT_ALLOW' })
    } finally {
      await ctx.close()
    }
  })

  it('registers a bounded tool workflow definition with the decomposition proposal', () => {
    expect(live2dLayerDecomposeDefinition).toMatchObject({
      id: LIVE2D_LAYERS_DECOMPOSE_ID,
      version: LIVE2D_LAYERS_AGENT_DEFINITION_VERSION,
      kind: 'workflow',
      allowedTools: [LAYERS_DECOMPOSE_TOOL_ID],
      proposalSchema: LIVE2D_LAYERS_DECOMPOSE_PROPOSAL_SCHEMA,
      projection: null,
      limits: {}
    })
    expect(validateAgentDefinition(live2dLayerDecomposeDefinition)).toEqual([])
    expect(live2dLayerAgentDefinitions.map((definition) => definition.id)).toEqual(
      expect.arrayContaining([LIVE2D_LAYERS_IMPORT_PSD_ID, LIVE2D_LAYERS_DECOMPOSE_ID])
    )
    expect(new Set(live2dLayerAgentDefinitions.map((definition) => definition.id)).size).toBe(
      live2dLayerAgentDefinitions.length
    )
    expect(live2dLayerDecomposeDefinition.toolWorkflow?.[0]).toMatchObject({
      toolId: LAYERS_DECOMPOSE_TOOL_ID
    })

    const snapshot = {
      documentId: 'l2ddoc_layers',
      preparationDocumentId: 'l2ddoc_prep',
      layerReadyArtAssetId: 'ast_ready',
      providerMode: 'hf_space',
      consentHash: CONSENT_HASH
    }
    expect(layersDecomposeInput(snapshot)).toEqual({
      documentId: 'l2ddoc_layers',
      preparationDocumentId: 'l2ddoc_prep',
      layerReadyArtAssetId: 'ast_ready',
      providerMode: 'hf_space',
      consentHash: CONSENT_HASH
    })
    expect(() => layersDecomposeInput({ ...snapshot, providerMode: null })).toThrow(/providerMode/)
    expect(() => layersDecomposeInput({ ...snapshot, layerReadyArtAssetId: null })).toThrow(
      /layerReadyArtAssetId/
    )
    expect(layersDecomposeInputSchema.safeParse({ ...snapshot, extra: true }).success).toBe(false)
    expect(layersDecomposeInputSchema.safeParse({ ...snapshot, consentHash: 'NOTHEX' }).success).toBe(false)
    expect(layersDecomposeInputSchema.safeParse({ ...snapshot, providerMode: 'manual_psd' }).success).toBe(
      false
    )
  })

  it('binds only the preparation document of the same version with the accepted art', async () => {
    const { ctx, seed, preparationId, layerReadyArtAssetId } = await fixture()
    try {
      const tool = decomposeTool(ctx)
      const spec = toolSpecOfHandle(tool)!
      const layersScope = { kind: 'live2dDocument', id: seed.documentIds.layers }
      const input = validInput(seed, preparationId, layerReadyArtAssetId)

      await expect(
        spec.scope!.resolveBinding(input, {
          run: { id: 'arun_scope', scope: { kind: 'live2dDocument', id: seed.documentIds.preparation } }
        })
      ).rejects.toThrow(/layers/)

      await expect(
        spec.scope!.resolveBinding(
          { ...input, documentId: seed.documentIds.preparation },
          {
            run: { id: 'arun_scope', scope: layersScope }
          }
        )
      ).rejects.toThrow(/documentId/)

      await expect(
        spec.scope!.resolveBinding(
          { ...input, preparationDocumentId: seed.documentIds.layers },
          { run: { id: 'arun_scope', scope: layersScope } }
        )
      ).rejects.toThrow(/preparation/)

      await expect(
        spec.scope!.resolveBinding(
          { ...input, layerReadyArtAssetId: 'ast_somewhere_else' },
          { run: { id: 'arun_scope', scope: layersScope } }
        )
      ).rejects.toThrow(/layer-ready/)

      const project = ctx.services.live2dProjects.getProject(seed.live2dProjectId)
      const otherVersion = ctx.services.live2dProjects.createVersion(
        seed.live2dProjectId,
        { sourceArtVersionId: seed.primaryArtVersionIds[0]!, allowDuplicateSource: false },
        project.rowVersion,
        IDS
      )
      const otherPreparation = ctx.services.live2dDocuments
        .listVersionDocuments(otherVersion.id)
        .find((document) => document.kind === 'preparation')
      if (!otherPreparation) throw new Error('other preparation document is missing')
      expect(
        await rejectionMessage(
          spec.scope!.resolveBinding(
            { ...input, preparationDocumentId: otherPreparation.id },
            { run: { id: 'arun_scope', scope: layersScope } }
          )
        )
      ).toMatch(/version/)
    } finally {
      await ctx.close()
    }
  })

  it('exposes the decomposition context through the domain snapshot', async () => {
    const { ctx, seed, preparationId, layerReadyArtAssetId } = await fixture()
    try {
      const domain = createLive2DHostDomain({
        documents: ctx.services.live2dDocuments,
        tools: layerTools(ctx)
      })
      expect(domain.definitions.map((definition) => definition.id)).toEqual(
        expect.arrayContaining([LIVE2D_LAYERS_IMPORT_PSD_ID, LIVE2D_LAYERS_DECOMPOSE_ID])
      )
      expect(domain.tools.map((tool) => tool.id)).toEqual(expect.arrayContaining([LAYERS_DECOMPOSE_TOOL_ID]))

      const resolved = await domain.resolveSnapshot(seed.documentIds.layers, {
        documentId: seed.documentIds.layers,
        documentKind: 'layers',
        projectVersionId: seed.live2dProjectVersionId,
        preparationDocumentId: preparationId,
        layerReadyArtAssetId,
        providerMode: 'private_worker'
      })
      expect(resolved.snapshot).toMatchObject({
        preparationDocumentId: preparationId,
        layerReadyArtAssetId,
        providerMode: 'private_worker',
        consentHash: null
      })
      const baseHashes = resolved.baseHashes
      expect(baseHashes.live2dDocument).toMatch(/^[0-9a-f]{64}$/)
      expect(hashCanonical(resolved.snapshot)).toMatch(/^[0-9a-f]{64}$/)
    } finally {
      await ctx.close()
    }
  })

  it('creates decomposition runs on the shared harness through the see-through service', async () => {
    const { ctx, seed, preparationId, layerReadyArtAssetId } = await fixture()
    try {
      const started = await ctx.services.live2dSeeThrough.start(
        seed.live2dProjectVersionId,
        { providerMode: 'private_worker' },
        'registration-shared-harness',
        IDS
      )
      const run = await ctx.services.agent.harness.getRun(started.agentRunId)
      expect(run).toMatchObject({
        definitionId: LIVE2D_LAYERS_DECOMPOSE_ID,
        definitionVersion: LIVE2D_LAYERS_AGENT_DEFINITION_VERSION,
        scope: { kind: 'live2dDocument', id: seed.documentIds.layers }
      })
      expect(run?.context).toMatchObject({
        projectVersionId: seed.live2dProjectVersionId,
        documentId: seed.documentIds.layers,
        preparationDocumentId: preparationId,
        layerReadyArtAssetId
      })
      await ctx.services.agent.harness.interrupt(started.agentRunId)
      const settled = await ctx.services.agent.harness.awaitTerminal(started.agentRunId)
      expect(settled.status).toBe('cancelled')
      expect(ctx.services.live2dEditRuns.listForDocument(seed.documentIds.layers)).toEqual([])
    } finally {
      await ctx.close()
    }
  })
})
