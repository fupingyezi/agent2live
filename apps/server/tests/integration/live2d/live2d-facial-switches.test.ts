import { describe, expect, it, vi } from 'vitest'
import {
  LIVE2D_BOARD_GENERATION_SCHEMA,
  LIVE2D_LAYER_STATE_PROPOSAL_SCHEMA,
  boardReferenceAssetsSchema,
  buildFacialExpressionPlan,
  isTerminalRunStatus,
  live2dBoardGenerationSchema,
  sha256Hex,
  targetRequirementsSchema,
  type BoardExpressionReferenceMeta
} from '@agent2live/contracts'
import type { ChatProvider, ChatResult, ImageProvider, ImageRequest } from '@agent2live/providers'
import type { RequestIds } from '../../../src/platform/services/request-ids'
import { prepareFacialPart } from '../../../src/domains/live2d/layers/agent-tools'
import { live2dBoardPromptHash } from '../../../src/domains/live2d/preparation/board-prompt'
import { createTestApp, type TestApp } from '../../helpers/app'
import { png } from '../../helpers/files'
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

describe('facial expression defaults', () => {
  it('builds the facial expression plan without any feature switch configuration', async () => {
    const ctx = await createTestApp()
    try {
      const fixture = await seedFacialFixture(ctx)
      await setFacialPreparation(ctx, fixture, { target: { expressions: [], mouthShapes: 'basic' } })
      await createChatConnection(ctx)
      installProvider(ctx, () =>
        chatResult(
          JSON.stringify({
            schemaVersion: LIVE2D_LAYER_STATE_PROPOSAL_SCHEMA,
            results: [
              {
                id: 'eyes.closed',
                kind: 'add_layer_state',
                label: '闭眼',
                status: 'failed',
                failureReason: '缺少可用闭眼参考',
                evidence: { summary: '缺少闭眼参考' }
              }
            ]
          })
        )
      )
      const response = await ctx.app.inject({
        method: 'POST',
        url: `/api/v1/live2d-documents/${fixture.documentId}/layer-state-runs`,
        headers: { ...ctx.auth, 'idempotency-key': 'default-facial-plan' },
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
      const frozen = (run.context as Record<string, unknown>).facialPlan as {
        entry: string
        items: Array<{ actionKey: string; progress: string }>
      }
      expect(frozen.entry).toBe('layers')
      expect(frozen.items.map((item) => item.actionKey)).toEqual(['default', 'eyes.closed', 'mouth.open'])
      const results = await waitFor(() => {
        const rows = ctx.db
          .prepare('select action_key as actionKey, status from live2d_facial_expression_results')
          .all() as Array<{ actionKey: string; status: string }>
        return rows.length === 3 && rows.every((row) => row.status !== 'pending' && row.status !== 'running')
          ? rows
          : null
      })
      expect(results.map((row) => row.actionKey).sort()).toEqual(['default', 'eyes.closed', 'mouth.open'])
      expect(results.find((row) => row.actionKey === 'eyes.closed')?.status).toBe('failed')
    } finally {
      await ctx.close()
    }
  })

  it('keeps ordinary layer-state complements on the generic flow without a facial plan', async () => {
    const ctx = await createTestApp()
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
                evidence: { summary: '普通补层只隐藏一层' }
              }
            ]
          })
        )
      )
      const response = await ctx.app.inject({
        method: 'POST',
        url: `/api/v1/live2d-documents/${fixture.documentId}/layer-state-runs`,
        headers: { ...ctx.auth, 'idempotency-key': 'default-layer-complement' },
        payload: {
          intent: '生成脸部表情',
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
    } finally {
      await ctx.close()
    }
  })
})

interface BoardDefaultsScenario {
  documentId: string
  promptHash: string
  model: { connectionId: string; modelId: string }
  sourceBytes: Buffer
  requests: Array<{ prompt: string; references: Buffer[] }>
  generated: Buffer[]
}

async function seedBoardDefaults(ctx: TestApp): Promise<BoardDefaultsScenario> {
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
          sizes: ['512x512']
        }
      }
    },
    IDS
  )
  ctx.db.prepare("update permission_policies set decision = 'allow' where capability = 'network'").run()
  const requests: Array<{ prompt: string; references: Buffer[] }> = []
  const generated: Buffer[] = []
  const provider: ImageProvider = {
    kind: 'image',
    async generate(request: ImageRequest) {
      requests.push({
        prompt: request.prompt,
        references: (request.referenceImages ?? []).map((reference) => reference.data)
      })
      const bytes = await png(64, 64, {
        r: 10 + requests.length,
        g: 20 + requests.length,
        b: 30 + requests.length
      })
      generated.push(bytes)
      return {
        model: 'mock-image/1',
        providerRequestId: null,
        images: [
          { data: bytes, mimeType: 'image/png' as const, sha256: sha256Hex(bytes), width: 64, height: 64 }
        ]
      }
    }
  }
  vi.spyOn(ctx.services.providerRegistry, 'image').mockResolvedValue(provider)
  return {
    documentId: document.id,
    promptHash,
    model: { connectionId: connection.id, modelId: 'mock-image' },
    sourceBytes: ctx.services.assets.openContent(seed.primaryArtworkAssetId).bytes,
    requests,
    generated
  }
}

async function waitForBoardCandidate(ctx: TestApp, documentId: string) {
  return waitFor(() => {
    const found = ctx.services.live2dEditRuns
      .listForDocument(documentId)
      .find((run) => run.proposalSchema === LIVE2D_BOARD_GENERATION_SCHEMA)
    return found ?? null
  })
}

describe('board generation defaults', () => {
  it('drives expression references from the generated main image', async () => {
    const ctx = await createTestApp()
    try {
      const scenario = await seedBoardDefaults(ctx)
      await ctx.services.live2dBoardGeneration.generate(
        scenario.documentId,
        { boardPromptHash: scenario.promptHash, model: scenario.model, size: '512x512' },
        'board-defaults-generation',
        IDS
      )
      const candidate = await waitForBoardCandidate(ctx, scenario.documentId)
      const mainBytes = scenario.generated[0]!
      expect(scenario.requests).toHaveLength(7)
      expect(scenario.requests[0]?.references[0]?.equals(scenario.sourceBytes)).toBe(true)
      expect(scenario.requests[1]?.prompt).toContain('双眼自然完全闭合')
      expect(scenario.requests[1]?.references[0]?.equals(mainBytes)).toBe(true)
      expect(scenario.requests[2]?.prompt).toContain('嘴巴自然张开')
      expect(scenario.requests[2]?.references[0]?.equals(mainBytes)).toBe(true)
      for (const index of [3, 4, 5, 6]) {
        expect(scenario.requests[index]?.references[0]?.equals(scenario.sourceBytes)).toBe(true)
      }
      const references = candidate.candidateState?.['boardReferenceAssets'] as
        | Array<{ expressionKey?: string; expressionMeta?: BoardExpressionReferenceMeta }>
        | undefined
      expect(references).toHaveLength(6)
      expect(references?.slice(0, 2).map((reference) => reference.expressionKey)).toEqual([
        'eyes.closed',
        'mouth.open'
      ])
      for (const reference of references?.slice(0, 2) ?? []) {
        expect(reference.expressionMeta).toMatchObject({
          mainAssetId: candidate.candidateState?.['boardArtAssetId'],
          mainContentHash: sha256Hex(mainBytes)
        })
      }
    } finally {
      await ctx.close()
    }
  })
})

describe('board generation retry defaults', () => {
  it('rejects retries after the main image changes', async () => {
    const ctx = await createTestApp()
    try {
      const scenario = await seedBoardDefaults(ctx)
      await ctx.services.live2dBoardGeneration.generate(
        scenario.documentId,
        { boardPromptHash: scenario.promptHash, model: scenario.model, size: '512x512' },
        'board-defaults-retry',
        IDS
      )
      const candidate = await waitForBoardCandidate(ctx, scenario.documentId)
      const current = ctx.services.live2dDocuments.get(scenario.documentId)
      const accepted = ctx.services.live2dEditRuns.accept(
        scenario.documentId,
        candidate.id,
        current.rowVersion,
        IDS
      )
      const mainHash = sha256Hex(scenario.generated[0]!)
      expect(accepted.state.boardArtContentHash).toBe(mainHash)
      const replacement = await ctx.services.assets.ingestGenerated({
        bytes: await png(64, 64, { r: 1, g: 2, b: 3 }),
        mimeType: 'image/png',
        sourceRef: 'board-replacement',
        modelRef: 'mock-image/1'
      })
      const replaced = ctx.services.live2dDocuments.patch(
        scenario.documentId,
        {
          state: {
            ...accepted.state,
            boardArtAssetId: replacement.asset.id,
            boardArtContentHash: replacement.asset.sha256
          }
        },
        accepted.rowVersion,
        IDS
      )
      await expect(
        ctx.services.live2dBoardGeneration.generate(
          replaced.id,
          {
            boardPromptHash: scenario.promptHash,
            model: scenario.model,
            size: '512x512',
            expressionRetry: {
              mainHash,
              actions: [{ actionKey: 'eyes.closed', label: '闭眼' }]
            }
          },
          'board-defaults-retry-stale',
          IDS
        )
      ).rejects.toMatchObject({ code: 'REQUEST_INVALID' })
    } finally {
      await ctx.close()
    }
  })
})

describe('reference metadata defaults', () => {
  it('treats external references without action metadata or transform as visual-only', async () => {
    const ctx = await createTestApp()
    try {
      const fixture = await seedFacialFixture(ctx)
      const facialPlan = buildFacialExpressionPlan({
        entry: 'layers',
        basePose: { eyes: 'open', mouth: 'closed' }
      })
      const deps = {
        documents: ctx.services.live2dDocuments,
        assets: ctx.services.assets
      }
      const unverified = await prepareFacialPart(
        deps,
        { documentId: fixture.documentId, actionKey: 'eyes.closed', referenceAssetId: 'ast_legacy_ref' },
        {
          facialPlan,
          boardReferenceAssets: [
            { assetId: 'ast_legacy_ref', role: 'expression', label: '表情参考', expressionKey: '闭眼' }
          ]
        },
        { runId: 'run-legacy-ref' }
      )
      expect(unverified).toMatchObject({
        quality: 'reference_only',
        parts: [],
        transform: null,
        reason: '参考缺少动作元数据，只能作为视觉参考'
      })
      const unregistered = await prepareFacialPart(
        deps,
        { documentId: fixture.documentId, actionKey: 'eyes.closed', referenceAssetId: 'ast_no_transform' },
        {
          facialPlan,
          boardReferenceAssets: [
            {
              assetId: 'ast_no_transform',
              role: 'expression',
              label: '表情参考 · 闭眼',
              expressionKey: 'eyes.closed',
              expressionMeta: {
                version: 'board-expression-reference/1',
                actionKey: 'eyes.closed',
                mainAssetId: 'ast_main',
                mainContentHash: 'a'.repeat(64),
                canvas: { width: 256, height: 256 },
                crop: null,
                transform: null,
                maskAssetId: null,
                partAssetIds: [],
                quality: { status: 'extractable', reason: null }
              }
            }
          ]
        },
        { runId: 'run-no-transform' }
      )
      expect(unregistered).toMatchObject({
        quality: 'reference_only',
        parts: [],
        transform: null,
        reason: expect.stringContaining('配准')
      })
    } finally {
      await ctx.close()
    }
  })
})

describe('response metadata without client version negotiation', () => {
  it('keeps expressionMeta for missing, current and future client versions including nested objects', async () => {
    const ctx = await createTestApp()
    try {
      const fixture = await seedFacialFixture(ctx)
      const updated = await setFacialPreparation(ctx, fixture, {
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
      ctx.services.live2dDocuments.patch(
        updated.id,
        {
          state: {
            ...updated.state,
            nested: { deeper: { expressionMeta: { keep: true } } }
          }
        },
        updated.rowVersion,
        IDS
      )
      const headers: Array<Record<string, string>> = [
        {},
        { 'x-agent2live-client-version': '1' },
        { 'x-agent2live-client-version': '2' },
        { 'x-agent2live-client-version': '999' }
      ]
      for (const extra of headers) {
        const response = await ctx.app.inject({
          method: 'GET',
          url: `/api/v1/live2d-documents/${fixture.seed.documentIds.preparation}`,
          headers: { ...ctx.auth, ...extra }
        })
        expect(response.statusCode).toBe(200)
        const state = response.json<{
          state: {
            boardReferenceAssets: Array<{ expressionMeta?: { actionKey?: string } }>
            nested: { deeper: { expressionMeta?: unknown } }
          }
        }>().state
        expect(state.boardReferenceAssets[0]?.expressionMeta).toMatchObject({
          actionKey: 'eyes.closed'
        })
        expect(state.nested.deeper.expressionMeta).toEqual({ keep: true })
      }
    } finally {
      await ctx.close()
    }
  })
})

describe('legacy board generation records', () => {
  it('reads main-image-only generation payloads as an empty reference list', () => {
    const parsed = live2dBoardGenerationSchema.parse({
      schemaVersion: LIVE2D_BOARD_GENERATION_SCHEMA,
      assetId: 'ast_main',
      width: 512,
      height: 512,
      promptHash: 'a'.repeat(64),
      generationSeq: 1,
      providerVersion: 'mock-image/1'
    })
    expect(parsed.boardReferenceAssets).toEqual([])
    expect(parsed.expressionFailures).toBeUndefined()
    expect(parsed.mainContentHash).toBeUndefined()
    const plan = buildFacialExpressionPlan({
      entry: 'board',
      basePose: { eyes: 'open', mouth: 'closed' },
      references: parsed.boardReferenceAssets
    })
    expect(
      plan.items.filter((item) => item.actionKey !== 'default').every((item) => item.progress === 'pending')
    ).toBe(true)
    expect(
      boardReferenceAssetsSchema.parse([
        { assetId: 'ast_ref', role: 'expression', label: '表情参考', expressionKey: '闭眼' }
      ])
    ).toHaveLength(1)
  })
})
