import { describe, expect, it, vi } from 'vitest'
import {
  LIVE2D_BOARD_GENERATION_SCHEMA,
  LIVE2D_LAYER_STATE_PROPOSAL_SCHEMA,
  boardReferenceAssetsSchema,
  buildFacialExpressionPlan,
  isTerminalRunStatus,
  live2dBoardGenerationSchema,
  targetRequirementsSchema
} from '@agent2live/contracts'
import type { ChatProvider, ChatResult, ImageRequest } from '@agent2live/providers'
import { sha256Hex } from '@agent2live/contracts'
import type { RequestIds } from '../../../src/platform/services/request-ids'
import { prepareFacialPart } from '../../../src/domains/live2d/layers/agent-tools'
import { createBoardGenerateCallback } from '../../../src/domains/live2d/preparation/board-generation'
import { live2dBoardPromptHash } from '../../../src/domains/live2d/preparation/board-prompt'
import { createTestApp, type TestApp } from '../../helpers/app'
import { seedFacialFixture, setFacialPreparation } from '../../helpers/live2d-facial-scenario'
import { seedLive2DM0 } from '../../helpers/seed-live2d-m0'

const IDS: RequestIds = { requestId: 'facial-switches-test', traceId: 'facial-switches-test' }

async function waitFor<T>(read: () => T | null | Promise<T | null>, timeoutMs = 8_000): Promise<T> {
  const started = Date.now()
  for (;;) {
    const value = await read()
    if (value !== null) return value
    if (Date.now() - started > timeoutMs) throw new Error('condition was not met')
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

function chatResult(text: string): ChatResult {
  return {
    text,
    model: 'fake-switch-chat',
    providerRequestId: null,
    usage: { inputTokens: 10, outputTokens: 10 }
  }
}

async function createChatConnection(ctx: TestApp): Promise<void> {
  const response = await ctx.app.inject({
    method: 'POST',
    url: '/api/v1/providers',
    headers: { ...ctx.auth, 'idempotency-key': 'facial-switch-provider' },
    payload: {
      label: 'Switch chat',
      kind: 'chat',
      adapter: 'mock',
      capabilities: {
        schemaVersion: 'provider-capabilities/1',
        chat: { maxImages: 8, maxPromptChars: 20_000, supportsVision: true }
      }
    }
  })
  expect(response.statusCode).toBe(201)
}

function installProvider(ctx: TestApp, generate: () => ChatResult): void {
  const provider: ChatProvider = {
    kind: 'chat',
    async generate() {
      return generate()
    }
  }
  vi.spyOn(ctx.services.providerRegistry, 'chat').mockResolvedValue(provider)
}

async function terminalRun(ctx: TestApp, runId: string) {
  return waitFor(async () => {
    const run = await ctx.services.agent.harness.getRun(runId)
    return run !== null && isTerminalRunStatus(run.status) ? run : null
  })
}

describe('facial expression feature switches', () => {
  it('falls back to the legacy layer state flow when the workbench switch is off', async () => {
    const ctx = await createTestApp({ facialFeatures: { workbench: false, board: true } })
    try {
      const fixture = await seedFacialFixture(ctx)
      await setFacialPreparation(ctx, fixture, { target: { expressions: [], mouthShapes: 'basic' } })
      await createChatConnection(ctx)
      const lashAsset = fixture.layerAssetIds['eye_left_lash']!
      installProvider(ctx, () =>
        chatResult(
          JSON.stringify({
            schemaVersion: LIVE2D_LAYER_STATE_PROPOSAL_SCHEMA,
            results: [
              {
                id: 'eyes.closed',
                kind: 'add_layer_state',
                label: '闭眼',
                status: 'ready',
                hideLayerIds: ['eye_left_lash'],
                newLayers: [
                  {
                    role: 'eyes',
                    name: '闭眼',
                    bbox: [64, 96, 112, 104],
                    pixelAssetId: lashAsset,
                    previewAssetId: lashAsset
                  }
                ],
                evidence: { summary: '旧流程只隐藏一层' }
              }
            ]
          })
        )
      )
      const response = await ctx.app.inject({
        method: 'POST',
        url: `/api/v1/live2d-documents/${fixture.documentId}/layer-state-runs`,
        headers: { ...ctx.auth, 'idempotency-key': 'switch-workbench-off' },
        payload: {
          intent: '生成脸部表情',
          mode: 'facial_expressions',
          basePose: { eyes: 'open', mouth: 'closed' },
          expectedDocumentRowVersion: fixture.document.rowVersion
        }
      })
      expect(response.statusCode).toBe(202)
      const started = response.json<{ agentRunId: string }>()
      const run = await terminalRun(ctx, started.agentRunId)
      expect(run.status).toBe('completed')
      expect((run.context as Record<string, unknown>).facialPlan).toBeUndefined()
      const candidate = await waitFor(() => {
        const items = ctx.services.live2dEditRuns
          .listForDocument(fixture.documentId)
          .filter((item) => item.resultId === 'eyes.closed')
        return items.length === 1 ? items[0]! : null
      })
      const stateOperation = candidate.candidateOperations?.find(
        (operation) => operation.type === 'add_layer_state'
      )
      if (stateOperation?.type !== 'add_layer_state') throw new Error('expected state operation')
      expect(stateOperation.state.hideLayerIds).toEqual(['eye_left_lash'])
      expect(ctx.db.prepare('select count(*) as count from live2d_facial_expression_results').get()).toEqual({
        count: 0
      })
      const resultsResponse = await ctx.app.inject({
        method: 'GET',
        url: `/api/v1/live2d-documents/${fixture.documentId}/facial-expression-results`,
        headers: ctx.auth
      })
      expect(resultsResponse.statusCode).toBe(200)
      expect(resultsResponse.json<{ items: unknown[] }>().items).toEqual([])
      const partsResponse = await ctx.app.inject({
        method: 'GET',
        url: `/api/v1/live2d-documents/${fixture.documentId}/facial-parts`,
        headers: ctx.auth
      })
      expect(partsResponse.statusCode).toBe(200)
    } finally {
      await ctx.close()
    }
  })

  it('keeps the legacy source-driven board generation when the board switch is off', async () => {
    const ctx = await createTestApp({ facialFeatures: { board: false } })
    try {
      const seed = await seedLive2DM0(ctx)
      const prompt = '银发少女正面主视图，透明背景。'
      const promptHash = live2dBoardPromptHash(prompt)
      const document = ctx.services.live2dDocuments.patch(
        seed.documentIds.preparation,
        {
          state: {
            ...ctx.services.live2dDocuments.get(seed.documentIds.preparation).state,
            boardPrompt: prompt,
            boardPromptHash: promptHash,
            target: targetRequirementsSchema.parse({
              schemaVersion: 'live2d-target-requirements/1',
              bodyRange: 'bust',
              requireHands: false,
              requireFeet: false,
              expressions: []
            })
          }
        },
        1,
        IDS
      )
      const connection = ctx.services.providerConnections.create(
        {
          label: 'Mock image',
          kind: 'image',
          adapter: 'mock',
          enabled: true,
          capabilities: {
            schemaVersion: 'provider-capabilities/1',
            image: {
              maxReferenceImages: 4,
              maxPromptChars: 20_000,
              supportsNegativePrompt: false,
              supportsWeightSyntax: false,
              supportsSeed: true,
              maxCount: 4,
              sizes: ['1024x1792']
            }
          }
        },
        IDS
      )
      const sourceBytes = Buffer.from('legacy-source')
      const requests: Array<{ prompt: string; references: Buffer[] }> = []
      let generated = 0
      const callback = createBoardGenerateCallback({
        documents: {
          listVersionDocuments: () => [document]
        } as unknown as Parameters<typeof createBoardGenerateCallback>[0]['documents'],
        assets: {
          openContent: () => ({
            asset: { id: seed.primaryArtworkAssetId, mediaType: 'image/png', width: 1024, height: 1792 },
            bytes: sourceBytes
          }),
          ingestGenerated: async (input: { bytes: Buffer; mimeType: string }) => {
            generated += 1
            return {
              asset: {
                id: `ast_legacy_${String(generated)}`,
                mediaType: input.mimeType,
                width: 1024,
                height: 1792,
                sha256: sha256Hex(input.bytes)
              }
            }
          }
        } as unknown as Parameters<typeof createBoardGenerateCallback>[0]['assets'],
        connections: ctx.services.providerConnections,
        registry: {
          image: async () => ({
            generate: async (request: ImageRequest) => {
              requests.push({
                prompt: request.prompt,
                references: (request.referenceImages ?? []).map((reference) => reference.data)
              })
              const bytes = Buffer.from(`legacy-image-${String(requests.length)}`)
              return {
                model: 'mock-image/1',
                providerRequestId: null,
                images: [
                  {
                    data: bytes,
                    mimeType: 'image/png' as const,
                    sha256: sha256Hex(bytes),
                    width: 1024,
                    height: 1792
                  }
                ]
              }
            }
          })
        } as unknown as Parameters<typeof createBoardGenerateCallback>[0]['registry'],
        sourceArtworkAssetId: () => seed.primaryArtworkAssetId,
        facialBoardEnabled: false
      })
      const output = await callback(
        {
          projectVersionId: seed.live2dProjectVersionId,
          boardPromptHash: promptHash,
          generationSeq: 1,
          providerConnectionId: connection.id,
          modelId: 'mock-image',
          imageSize: '1024x1792'
        },
        { runId: 'arun_legacy_board', signal: new AbortController().signal }
      )
      expect(requests).toHaveLength(6)
      expect(requests[0]?.prompt).toContain('不要拆成多张参考图')
      expect(requests[1]?.prompt).toContain('闭眼、张嘴、微笑')
      expect(requests.every((request) => request.references[0]?.equals(sourceBytes) === true)).toBe(true)
      expect(output.boardReferenceAssets?.map((reference) => reference.role)).toEqual([
        'expression',
        'palette',
        'view',
        'detail',
        'occlusion'
      ])
      expect(output.boardReferenceAssets?.[0]).toMatchObject({ label: '表情参考' })
      expect(output.boardReferenceAssets?.[0]?.expressionMeta).toBeUndefined()
      expect(output.expressionFailures).toBeUndefined()
      expect(output.mainContentHash).toBeUndefined()

      const retryRejected = ctx.services.live2dBoardGeneration.generate(
        document.id,
        {
          boardPromptHash: promptHash,
          expressionRetry: {
            mainHash: 'f'.repeat(64),
            actions: [{ actionKey: 'eyes.closed', label: '闭眼' }]
          }
        },
        'switch-board-off-retry',
        IDS
      )
      await expect(retryRejected).rejects.toMatchObject({ code: 'REQUEST_INVALID' })
    } finally {
      await ctx.close()
    }
  })

  it('treats legacy references without action metadata as visual-only for the new workbench', async () => {
    const ctx = await createTestApp({ facialFeatures: { workbench: true } })
    try {
      const fixture = await seedFacialFixture(ctx)
      const facialPlan = buildFacialExpressionPlan({
        entry: 'layers',
        basePose: { eyes: 'open', mouth: 'closed' }
      })
      const result = await prepareFacialPart(
        { documents: ctx.services.live2dDocuments, assets: ctx.services.assets },
        { documentId: fixture.documentId, actionKey: 'eyes.closed', referenceAssetId: 'ast_legacy_ref' },
        {
          facialPlan,
          boardReferenceAssets: [
            { assetId: 'ast_legacy_ref', role: 'expression', label: '表情参考', expressionKey: '闭眼' }
          ]
        },
        { runId: 'run-legacy-ref' }
      )
      expect(result).toMatchObject({
        quality: 'reference_only',
        parts: [],
        transform: null,
        reason: '参考缺少动作元数据，只能作为视觉参考'
      })

      await setFacialPreparation(ctx, fixture, {
        target: { expressions: [], mouthShapes: 'basic' },
        references: [
          {
            assetId: 'ast_meta_ref',
            role: 'expression',
            label: '表情参考 · 闭眼',
            expressionKey: 'eyes.closed',
            expressionMeta: {
              version: 'board-expression-reference/1',
              actionKey: 'eyes.closed',
              mainAssetId: 'ast_meta_main',
              mainContentHash: 'a'.repeat(64),
              canvas: { width: 256, height: 256 },
              crop: null,
              transform: { scale: 1, offsetX: 0, offsetY: 0, rotationDeg: 0 },
              maskAssetId: null,
              partAssetIds: [],
              quality: { status: 'extractable', reason: null }
            }
          }
        ]
      })
      const legacyResponse = await ctx.app.inject({
        method: 'GET',
        url: `/api/v1/live2d-documents/${fixture.seed.documentIds.preparation}`,
        headers: ctx.auth
      })
      const legacyState = legacyResponse.json<{
        state: { boardReferenceAssets: Array<Record<string, unknown>> }
      }>().state
      expect(legacyState.boardReferenceAssets[0]?.expressionMeta).toBeUndefined()
      const modernResponse = await ctx.app.inject({
        method: 'GET',
        url: `/api/v1/live2d-documents/${fixture.seed.documentIds.preparation}`,
        headers: { ...ctx.auth, 'x-agent2live-client-version': '2' }
      })
      const modernState = modernResponse.json<{
        state: { boardReferenceAssets: Array<Record<string, unknown>> }
      }>().state
      expect(modernState.boardReferenceAssets[0]?.expressionMeta).toMatchObject({
        actionKey: 'eyes.closed'
      })
    } finally {
      await ctx.close()
    }
  })
})

describe('legacy strict contract compatibility', () => {
  it('accepts old board generation payloads and reference entries without the new optional fields', () => {
    const parsed = live2dBoardGenerationSchema.parse({
      schemaVersion: LIVE2D_BOARD_GENERATION_SCHEMA,
      assetId: 'ast_main',
      width: 512,
      height: 512,
      boardReferenceAssets: [
        { assetId: 'ast_ref', role: 'expression', label: '表情参考 · 闭眼', expressionKey: '闭眼' }
      ],
      promptHash: 'a'.repeat(64),
      generationSeq: 1,
      providerVersion: 'mock-image/1'
    })
    expect(parsed.boardReferenceAssets?.[0]?.expressionMeta).toBeUndefined()
    expect(parsed.expressionFailures).toBeUndefined()
    expect(parsed.mainContentHash).toBeUndefined()
    expect(
      boardReferenceAssetsSchema.parse([
        { assetId: 'ast_ref', role: 'expression', label: '表情参考', expressionKey: '闭眼' }
      ])
    ).toHaveLength(1)
  })
})
