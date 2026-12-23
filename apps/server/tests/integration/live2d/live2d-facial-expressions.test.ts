import sharp from 'sharp'
import { describe, expect, it, vi } from 'vitest'
import {
  LIVE2D_LAYER_STATE_PROPOSAL_SCHEMA,
  hashCanonical,
  isTerminalRunStatus,
  live2dLayerDocumentStateSchema,
  live2dLayerStateOutputSchema,
  targetRequirementsSchema
} from '@agent2live/contracts'
import { newId } from '@agent2live/contracts'
import type { ChatProvider, ChatRequest, ChatResult, ImageRequest } from '@agent2live/providers'
import { sha256Hex } from '@agent2live/contracts'
import type { RequestIds } from '../../../src/platform/services/request-ids'
import { LayerPreviewService } from '../../../src/domains/live2d/layers/preview-service'
import { LayerStateAdapter } from '../../../src/domains/live2d/layers/layer-state-adapter'
import {
  LIVE2D_LAYERS_AGENT_DEFINITION_VERSION,
  LIVE2D_LAYERS_STATE_ID
} from '../../../src/domains/live2d/layers/agent-definitions'
import {
  createBoardGenerateCallback,
  defaultBoardReferencePrompts
} from '../../../src/domains/live2d/preparation/board-generation'
import { live2dBoardPromptHash } from '../../../src/domains/live2d/preparation/board-prompt'
import { live2dLayerStateDefinition } from '../../../src/domains/live2d/layers/agent-definitions'
import { createTestApp, type TestApp } from '../../helpers/app'
import {
  FACIAL_FIXTURE_HEIGHT,
  FACIAL_FIXTURE_WIDTH,
  facialFixtureLayers
} from '../../helpers/live2d-psd-fixture'
import { seedFacialFixture, setFacialPreparation } from '../../helpers/live2d-facial-scenario'
import { seedLive2DM0 } from '../../helpers/seed-live2d-m0'

const IDS: RequestIds = { requestId: 'facial-expressions-test', traceId: 'facial-expressions-test' }

async function waitFor<T>(read: () => T | null | Promise<T | null>, timeoutMs = 8_000): Promise<T> {
  const started = Date.now()
  for (;;) {
    const value = await read()
    if (value !== null) return value
    if (Date.now() - started > timeoutMs) throw new Error('condition was not met')
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

async function pixelAt(bytes: Buffer, x: number, y: number): Promise<[number, number, number, number]> {
  const { data, info } = await sharp(bytes).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
  const offset = (y * info.width + x) * 4
  return [data[offset] ?? 0, data[offset + 1] ?? 0, data[offset + 2] ?? 0, data[offset + 3] ?? 0]
}

async function createChatConnection(ctx: TestApp): Promise<string> {
  const response = await ctx.app.inject({
    method: 'POST',
    url: '/api/v1/providers',
    headers: { ...ctx.auth, 'idempotency-key': 'facial-chat-provider' },
    payload: {
      label: 'Facial chat',
      kind: 'chat',
      adapter: 'mock',
      capabilities: {
        schemaVersion: 'provider-capabilities/1',
        chat: { maxImages: 8, maxPromptChars: 20_000, supportsVision: true }
      }
    }
  })
  expect(response.statusCode).toBe(201)
  return response.json<{ id: string }>().id
}

function chatResult(text: string): ChatResult {
  return {
    text,
    model: 'fake-facial-chat',
    providerRequestId: null,
    usage: { inputTokens: 10, outputTokens: 10 }
  }
}

function installProvider(ctx: TestApp, generate: (request: ChatRequest) => ChatResult): void {
  const provider: ChatProvider = {
    kind: 'chat',
    async generate(request) {
      return generate(request)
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

describe('facial expression fixture', () => {
  it('lays out eleven eye layers, multi-layer mouth and protected occluders with distinct sample colors', async () => {
    const layers = facialFixtureLayers()
    expect(layers.filter((layer) => layer.role === 'eyes')).toHaveLength(11)
    expect(layers.filter((layer) => layer.role === 'mouth')).toHaveLength(3)
    expect(layers.find((layer) => layer.id === 'decoration')?.visible).toBe(false)

    const ctx = await createTestApp()
    try {
      const fixture = await seedFacialFixture(ctx)
      const previews = new LayerPreviewService({ assets: ctx.services.assets })
      const rendered = await previews.render({
        documentId: fixture.documentId,
        state: fixture.state,
        operations: null
      })
      expect(rendered.width).toBe(FACIAL_FIXTURE_WIDTH)
      expect(rendered.height).toBe(FACIAL_FIXTURE_HEIGHT)
      const bytes = ctx.services.assets.openContent(rendered.beforeAssetId).bytes
      for (const layer of layers) {
        if (!layer.visible) continue
        const point = fixture.samplePoints[layer.id]!
        expect(await pixelAt(bytes, point[0], point[1])).toEqual(layer.color)
      }
      expect(await pixelAt(bytes, 20, 20)).toEqual([0, 0, 0, 0])
    } finally {
      await ctx.close()
    }
  })
})

describe('board reference prompt actions', () => {
  it('generates closed eyes and open mouth as two independent expression references when expressions are empty', () => {
    const defaults = defaultBoardReferencePrompts({})
    const expressions = defaults.filter((reference) => reference.role === 'expression')
    expect(expressions.map((reference) => reference.label)).toEqual(['表情参考 · 闭眼', '表情参考 · 张嘴'])
    expect(expressions.map((reference) => reference.expressionKey)).toEqual(['eyes.closed', 'mouth.open'])
    expect(expressions[0]?.prompt).toContain('双眼自然完全闭合')
    expect(expressions[1]?.prompt).toContain('嘴巴自然张开')
    expect(expressions[0]?.prompt).toContain('以提供的正面主图为底')
    expect(expressions[0]?.prompt).toContain('只输出一个姿态')
  })

  it('merges project expressions with the default actions and keeps each action once', () => {
    const prompts = defaultBoardReferencePrompts({
      target: targetRequirementsSchema.parse({
        schemaVersion: 'live2d-target-requirements/1',
        bodyRange: 'bust',
        requireHands: false,
        requireFeet: false,
        expressions: ['微笑', '闭眼']
      })
    })
    const expressions = prompts.filter((reference) => reference.role === 'expression')
    expect(expressions.map((reference) => reference.expressionKey)).toEqual([
      'eyes.closed',
      'mouth.open',
      'mouth.smile'
    ])
  })
})

describe('board generation main-driven references', () => {
  it('sends the main image to every expression request and the source artwork to other references', async () => {
    const ctx = await createTestApp()
    try {
      const seed = await seedLive2DM0(ctx)
      const prompt = [
        '【主视图】',
        '银发少女正面主视图，透明背景。',
        '',
        '【表情参考：微笑】',
        '银发少女微笑表情参考，保持发型与服装一致。'
      ].join('\n')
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
      const sourceBytes = Buffer.from('source-artwork-bytes')
      const requests: Array<{ prompt: string; referenceBytes: Buffer[] }> = []
      const generatedAssets = new Map<string, Buffer>()
      let generated = 0
      const callback = createBoardGenerateCallback({
        documents: {
          listVersionDocuments: () => [document]
        } as unknown as Parameters<typeof createBoardGenerateCallback>[0]['documents'],
        assets: {
          openContent: (assetId: string) => {
            if (assetId === seed.primaryArtworkAssetId) {
              return {
                asset: { id: assetId, mediaType: 'image/png', width: 320, height: 480 },
                bytes: sourceBytes
              }
            }
            const bytes = generatedAssets.get(assetId)
            if (bytes === undefined) throw new Error(`missing asset ${assetId}`)
            return { asset: { id: assetId, mediaType: 'image/png', width: 1024, height: 1792 }, bytes }
          },
          ingestGenerated: async (input: { bytes: Buffer; mimeType: string }) => {
            generated += 1
            const assetId = `ast_generated_${String(generated)}`
            generatedAssets.set(assetId, input.bytes)
            const bytes = input.bytes
            return {
              asset: {
                id: assetId,
                mediaType: input.mimeType,
                width: 1024,
                height: 1792,
                sha256: sha256Hex(bytes)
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
                referenceBytes: (request.referenceImages ?? []).map((reference) => reference.data)
              })
              const bytes = Buffer.from(`generated-${String(requests.length)}`)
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
        sourceArtworkAssetId: () => seed.primaryArtworkAssetId
      })

      const result = await callback(
        {
          projectVersionId: seed.live2dProjectVersionId,
          boardPromptHash: promptHash,
          generationSeq: 1,
          providerConnectionId: connection.id,
          modelId: 'mock-image',
          imageSize: '1024x1792'
        },
        { runId: 'arun_facial_board', signal: new AbortController().signal }
      )

      const mainBytes = Buffer.from('generated-1')
      expect(requests.length).toBe(1 + 3 + 4)
      expect(requests[0]?.referenceBytes[0]?.equals(sourceBytes)).toBe(true)
      expect(requests[0]?.prompt).toContain('银发少女正面主视图')
      expect(requests[1]?.prompt).toContain('双眼自然完全闭合')
      expect(requests[2]?.prompt).toContain('嘴巴自然张开')
      expect(requests[3]?.prompt).toContain('本动作补充要求：银发少女微笑表情参考')
      for (const index of [1, 2, 3]) {
        expect(requests[index]?.referenceBytes[0]?.equals(mainBytes)).toBe(true)
        expect(requests[index]?.prompt).toContain('只输出一个姿态')
        expect(requests[index]?.prompt).not.toContain('银发少女正面主视图')
      }
      for (const index of [4, 5, 6, 7]) {
        expect(requests[index]?.referenceBytes[0]?.equals(sourceBytes)).toBe(true)
      }
      const expressions = (result.boardReferenceAssets ?? []).filter(
        (reference) => reference.role === 'expression'
      )
      expect(expressions.map((reference) => reference.expressionKey)).toEqual([
        'eyes.closed',
        'mouth.open',
        'mouth.smile'
      ])
      expect(expressions[0]?.expressionMeta).toMatchObject({
        version: 'board-expression-reference/1',
        actionKey: 'eyes.closed',
        mainAssetId: result.assetId,
        mainContentHash: sha256Hex(mainBytes),
        canvas: { width: 1024, height: 1792 },
        quality: { status: 'extractable' }
      })
      expect(result.mainContentHash).toBe(sha256Hex(mainBytes))
      expect(result.expressionFailures).toBeUndefined()
      expect(result.boardReferenceAssets?.map((reference) => reference.role)).toEqual([
        'expression',
        'expression',
        'expression',
        'palette',
        'view',
        'detail',
        'occlusion'
      ])
    } finally {
      await ctx.close()
    }
  })
})

describe('layer state run baseline', () => {
  it('keeps the model hide list, drops missing-plan items and leaves failed results unrecorded', async () => {
    const ctx = await createTestApp()
    try {
      const fixture = await seedFacialFixture(ctx)
      await setFacialPreparation(ctx, fixture, {
        target: { expressions: [], mouthShapes: 'basic' }
      })
      await createChatConnection(ctx)
      const scriptedOutput = {
        schemaVersion: LIVE2D_LAYER_STATE_PROPOSAL_SCHEMA,
        results: [
          {
            id: 'eyes.closed',
            kind: 'add_layer_state',
            label: '闭眼',
            status: 'ready',
            hideLayerIds: ['eye_left_lash', 'eye_right_lash'],
            newLayers: [
              {
                role: 'eyes',
                name: '眼线',
                bbox: [64, 96, 112, 104],
                pixelAssetId: fixture.layerAssetIds['eye_left_lash'],
                previewAssetId: fixture.layerAssetIds['eye_left_lash']
              }
            ],
            evidence: { summary: '只隐藏两条睫毛' }
          },
          {
            id: 'mouth.open',
            kind: 'add_layer_state',
            label: '张嘴',
            status: 'ready',
            hideLayerIds: ['mouth_line'],
            newLayers: [
              {
                role: 'mouth',
                name: '张嘴',
                bbox: [100, 150, 156, 196],
                pixelAssetId: 'ast_missing',
                previewAssetId: 'ast_missing'
              }
            ],
            evidence: { summary: '资产缺失' }
          },
          {
            id: 'mouth.smile',
            kind: 'add_layer_state',
            label: '微笑',
            status: 'failed',
            failureReason: '缺少微笑参考',
            evidence: { summary: '没有微笑参考' }
          }
        ]
      }
      installProvider(ctx, () => chatResult(JSON.stringify(scriptedOutput)))

      const response = await ctx.app.inject({
        method: 'POST',
        url: `/api/v1/live2d-documents/${fixture.documentId}/layer-state-runs`,
        headers: { ...ctx.auth, 'idempotency-key': 'facial-baseline-run' },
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

      const candidates = await waitFor(() => {
        const items = ctx.services.live2dEditRuns
          .listForDocument(fixture.documentId)
          .filter((candidate) => candidate.proposalSchema === LIVE2D_LAYER_STATE_PROPOSAL_SCHEMA)
        return items.length === 1 ? items : null
      })
      expect(candidates).toHaveLength(1)
      expect(candidates[0]).toMatchObject({ resultId: 'eyes.closed' })
      expect(candidates[0]?.candidateOperations).toMatchObject([
        { type: 'add_layer' },
        { type: 'add_layer_state', state: { hideLayerIds: ['eye_left_lash', 'eye_right_lash'] } }
      ])
      expect(ctx.db.prepare('select count(*) as count from live2d_facial_expression_results').get()).toEqual({
        count: 0
      })
      const untouched = ctx.services.live2dDocuments.get(fixture.documentId)
      expect(untouched.contentHash).toBe(fixture.document.contentHash)
    } finally {
      await ctx.close()
    }
  })
})

describe('facial expression plan freezing', () => {
  it('freezes a server computed plan in the run context and projects it to the model', async () => {
    const ctx = await createTestApp()
    try {
      const fixture = await seedFacialFixture(ctx)
      await setFacialPreparation(ctx, fixture, {
        target: { expressions: ['微笑'], mouthShapes: 'basic' }
      })
      await createChatConnection(ctx)
      installProvider(ctx, () =>
        chatResult(JSON.stringify({ schemaVersion: LIVE2D_LAYER_STATE_PROPOSAL_SCHEMA, results: [] }))
      )

      const response = await ctx.app.inject({
        method: 'POST',
        url: `/api/v1/live2d-documents/${fixture.documentId}/layer-state-runs`,
        headers: { ...ctx.auth, 'idempotency-key': 'facial-plan-run' },
        payload: {
          intent: '生成脸部表情',
          mode: 'facial_expressions',
          basePose: { eyes: 'open', mouth: 'closed' },
          expectedDocumentRowVersion: fixture.document.rowVersion
        }
      })
      expect(response.statusCode).toBe(202)
      const started = response.json<{ agentRunId: string }>()
      const run = await ctx.services.agent.harness.getRun(started.agentRunId)
      expect(run).not.toBeNull()
      const runContext = run!.context as Record<string, unknown>
      const frozen = runContext.facialPlan as {
        planVersion: string
        entry: string
        items: Array<{ actionKey: string; label: string; progress: string; required: boolean }>
      }
      expect(frozen).toMatchObject({
        schemaVersion: 'facial-expression-plan/1',
        entry: 'layers',
        basePose: { eyes: 'open', mouth: 'closed' }
      })
      expect(frozen.items.map((item) => item.actionKey)).toEqual([
        'default',
        'eyes.closed',
        'mouth.open',
        'mouth.smile'
      ])
      expect(frozen.items[1]).toMatchObject({
        label: '闭眼',
        progress: 'pending',
        required: true
      })
      expect(frozen.items[3]).toMatchObject({ label: '微笑', progress: 'pending', required: true })
      expect(runContext.facialPlanVersion).toBe(frozen.planVersion)

      await setFacialPreparation(ctx, fixture, { target: { expressions: ['惊讶'] } })
      const reread = await ctx.services.agent.harness.getRun(started.agentRunId)
      expect((reread!.context as Record<string, unknown>).facialPlan).toEqual(runContext.facialPlan)

      const projection = live2dLayerStateDefinition.projection
      expect(projection).not.toBeNull()
      const sections = projection!.project({
        snapshot: {
          ...runContext,
          documents: { layers: { state: fixture.state } }
        },
        steers: [],
        injected: []
      })
      const planSection = sections.find((section) => section.id === 'facial_plan')
      expect(planSection?.text).toContain(`planVersion=${frozen.planVersion}`)
      expect(planSection?.text).toContain('action=eyes.closed label=闭眼 scope=eyes')
      expect(planSection?.text).toContain('progress=pending')
      expect(planSection?.text).toContain('action=mouth.smile label=微笑')
    } finally {
      await ctx.close()
    }
  })

  it('rejects a facial plan that exceeds the result limit instead of truncating it', async () => {
    const ctx = await createTestApp()
    try {
      const fixture = await seedFacialFixture(ctx)
      const expressions = Array.from({ length: 20 }, (_, index) => `目标表情${String(index)}`)
      const actions = Array.from({ length: 32 }, (_, index) => `显式动作${String(index)}`)
      await setFacialPreparation(ctx, fixture, {
        target: { expressions, mouthShapes: 'basic' }
      })
      await createChatConnection(ctx)
      installProvider(ctx, () => {
        throw new Error('provider must not be called')
      })

      const response = await ctx.app.inject({
        method: 'POST',
        url: `/api/v1/live2d-documents/${fixture.documentId}/layer-state-runs`,
        headers: { ...ctx.auth, 'idempotency-key': 'facial-plan-overflow' },
        payload: {
          intent: '生成脸部表情',
          mode: 'facial_expressions',
          actions,
          basePose: { eyes: 'open', mouth: 'closed' },
          expectedDocumentRowVersion: fixture.document.rowVersion
        }
      })
      expect(response.statusCode).toBe(400)
      const body = response.json<{ error: { code: string; details: { reason?: string } } }>()
      expect(body.error.code).toBe('REQUEST_INVALID')
      expect(body.error.details.reason).toContain('32')
    } finally {
      await ctx.close()
    }
  })
})

function stateAdapter(ctx: TestApp): LayerStateAdapter {
  return new LayerStateAdapter({
    db: ctx.db,
    documents: ctx.services.live2dDocuments,
    editRuns: ctx.services.live2dEditRuns,
    previews: new LayerPreviewService({ assets: ctx.services.assets }),
    assets: ctx.services.assets
  })
}

async function completedStateRun(
  ctx: TestApp,
  fixture: Awaited<ReturnType<typeof seedFacialFixture>>,
  definitionVersion: string
) {
  const payload = live2dLayerStateOutputSchema.parse({
    schemaVersion: LIVE2D_LAYER_STATE_PROPOSAL_SCHEMA,
    results: [
      {
        id: 'eyes.closed',
        kind: 'add_layer_state',
        label: '闭眼',
        status: 'ready',
        hideLayerIds: ['eye_left_white'],
        newLayers: [
          {
            role: 'eyes',
            name: '闭眼',
            bbox: [64, 96, 112, 104],
            pixelAssetId: fixture.layerAssetIds['eye_left_lash'],
            previewAssetId: fixture.layerAssetIds['eye_left_lash']
          }
        ],
        evidence: { summary: '使用已有资产' }
      }
    ]
  })
  const runId = newId('agentRun')
  const sessionId = newId('agentSession')
  const now = ctx.clock.now()
  ctx.db.prepare('insert into agent_sessions (id, created_at) values (?, ?)').run(sessionId, now)
  ctx.db
    .prepare(
      `insert into agent_runs
       (id, session_id, parent_run_id, definition_id, definition_version, scope_kind, scope_id,
        status, input_hash, context_json, provider_connection_id, provider_model_id, idempotency_key,
        output_json, error_code, created_at, finished_at)
       values (?, ?, null, ?, ?, 'live2dDocument', ?, 'completed', ?, ?, null, null, ?, ?, null, ?, ?)`
    )
    .run(
      runId,
      sessionId,
      LIVE2D_LAYERS_STATE_ID,
      definitionVersion,
      fixture.documentId,
      hashCanonical({ runId }),
      JSON.stringify({
        input: {
          projectVersionId: fixture.seed.live2dProjectVersionId,
          documentId: fixture.documentId,
          documentKind: 'layers',
          intent: '生成脸部表情',
          source: 'agent',
          boardReferenceAssets: []
        },
        baseHashes: { live2dDocument: fixture.document.contentHash },
        snapshotRef: null
      }),
      `version-${definitionVersion}-${runId}`,
      JSON.stringify({
        kind: 'proposal',
        proposalSchema: LIVE2D_LAYER_STATE_PROPOSAL_SCHEMA,
        proposalHash: hashCanonical(payload),
        payload
      }),
      now,
      now
    )
  return ctx.services.agent.harness.getRun(runId)
}

describe('layer state definition version recovery', () => {
  it('finalizes a current-version normal-mode run without a facial plan', async () => {
    const ctx = await createTestApp()
    try {
      const fixture = await seedFacialFixture(ctx)
      const run = await completedStateRun(ctx, fixture, LIVE2D_LAYERS_AGENT_DEFINITION_VERSION)
      expect(run?.definitionVersion).toBe(LIVE2D_LAYERS_AGENT_DEFINITION_VERSION)
      expect(await stateAdapter(ctx).finalizeCompletedRun(run!)).toBe('recorded')
      const candidates = ctx.services.live2dEditRuns.listForDocument(fixture.documentId)
      expect(candidates).toHaveLength(1)
      expect(candidates[0]?.resultId).toBe('eyes.closed')
      expect(candidates[0]?.context).not.toHaveProperty('facialPlan')
    } finally {
      await ctx.close()
    }
  })

  it.each(['7.2.0', '7.3.0'])('ignores completed runs from the retired %s definition', async (version) => {
    const ctx = await createTestApp()
    try {
      const fixture = await seedFacialFixture(ctx)
      const run = await completedStateRun(ctx, fixture, version)
      expect(await stateAdapter(ctx).finalizeCompletedRun(run!)).toBe('skipped')
      expect(ctx.services.live2dEditRuns.listForDocument(fixture.documentId)).toEqual([])
    } finally {
      await ctx.close()
    }
  })
})

describe('facial expression state candidates', () => {
  it('completes hide sets, orders new layers and restores the exact default frame after cycling states', async () => {
    const ctx = await createTestApp()
    try {
      const fixture = await seedFacialFixture(ctx)
      await setFacialPreparation(ctx, fixture, { target: { expressions: [], mouthShapes: 'basic' } })
      await createChatConnection(ctx)
      const leftLashAsset = fixture.layerAssetIds['eye_left_lash']
      const mouthInnerAsset = fixture.layerAssetIds['mouth_inner']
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
                hideLayerIds: ['eye_left_lash', 'eye_right_lash'],
                newLayers: [
                  {
                    role: 'eyes',
                    name: '左眼线',
                    bbox: [64, 112, 112, 120],
                    pixelAssetId: leftLashAsset,
                    previewAssetId: leftLashAsset
                  },
                  {
                    role: 'eyes',
                    name: '右眼线',
                    bbox: [144, 112, 192, 120],
                    pixelAssetId: leftLashAsset,
                    previewAssetId: leftLashAsset
                  }
                ],
                evidence: { summary: '闭合双眼' }
              },
              {
                id: 'mouth.open',
                kind: 'add_layer_state',
                label: '张嘴',
                status: 'ready',
                hideLayerIds: ['mouth_line'],
                newLayers: [
                  {
                    role: 'mouth',
                    name: '口腔',
                    bbox: [112, 164, 144, 184],
                    pixelAssetId: mouthInnerAsset,
                    previewAssetId: mouthInnerAsset
                  }
                ],
                evidence: { summary: '张开嘴部' }
              }
            ]
          })
        )
      )

      const response = await ctx.app.inject({
        method: 'POST',
        url: `/api/v1/live2d-documents/${fixture.documentId}/layer-state-runs`,
        headers: { ...ctx.auth, 'idempotency-key': 'facial-flow-run' },
        payload: {
          intent: '生成脸部表情',
          mode: 'facial_expressions',
          basePose: { eyes: 'open', mouth: 'closed' },
          expectedDocumentRowVersion: fixture.document.rowVersion
        }
      })
      expect(response.statusCode).toBe(202)
      const started = response.json<{ agentRunId: string }>()
      const settled = await terminalRun(ctx, started.agentRunId)
      expect(settled.status).toBe('completed')

      const candidates = await waitFor(() => {
        const items = ctx.services.live2dEditRuns
          .listForDocument(fixture.documentId)
          .filter((candidate) => candidate.proposalSchema === LIVE2D_LAYER_STATE_PROPOSAL_SCHEMA)
        return items.length === 2 ? items : null
      })
      const closedCandidate = candidates.find((candidate) => candidate.resultId === 'eyes.closed')!
      const mouthCandidate = candidates.find((candidate) => candidate.resultId === 'mouth.open')!
      const closedStateOp = closedCandidate.candidateOperations?.find(
        (operation) => operation.type === 'add_layer_state'
      )
      expect(closedStateOp).toMatchObject({
        type: 'add_layer_state',
        state: { id: 'eyes.closed', label: '闭眼', source: 'agent' }
      })
      if (closedStateOp?.type !== 'add_layer_state') throw new Error('expected add_layer_state')
      expect(closedStateOp.state.hideLayerIds).toHaveLength(11)
      expect(closedStateOp.state.showLayerIds).toHaveLength(2)
      const closedLayers = (closedCandidate.candidateOperations ?? []).filter(
        (operation) => operation.type === 'add_layer'
      )
      expect(closedLayers.map((operation) => operation.layer.name)).toEqual(['闭眼·左眼线', '闭眼·右眼线'])
      expect(closedLayers[0]).toMatchObject({ afterLayerId: 'eye_right_lash' })
      expect(closedCandidate.evidence).toMatchObject({
        derivedOperationsHash: expect.stringMatching(/^[0-9a-f]{64}$/),
        groupFingerprint: expect.stringMatching(/^[0-9a-f]{64}$/),
        facialFrames: expect.objectContaining({
          defaultAssetId: expect.stringMatching(/^ast_/),
          hiddenAssetId: expect.stringMatching(/^ast_/),
          finalAssetId: expect.stringMatching(/^ast_/)
        }),
        previewMetrics: expect.objectContaining({
          holes: 0,
          changedOutsideRegion: 0,
          protectedChanged: 0,
          residualOriginal: 0
        })
      })
      expect(closedCandidate.context).toMatchObject({
        facial: {
          actionKey: 'eyes.closed',
          actionLabel: '闭眼',
          hideLayerIds: closedStateOp.state.hideLayerIds
        }
      })
      expect(
        (closedCandidate.evidence as { previewMetrics: { actionRegionChanged: number } }).previewMetrics
          .actionRegionChanged
      ).toBeGreaterThan(0)

      const mouthStateOp = mouthCandidate.candidateOperations?.find(
        (operation) => operation.type === 'add_layer_state'
      )
      if (mouthStateOp?.type !== 'add_layer_state') throw new Error('expected mouth add_layer_state')
      expect(mouthStateOp.state.hideLayerIds).toEqual(['mouth_inner', 'mouth_teeth', 'mouth_line'])
      const mouthLayer = (mouthCandidate.candidateOperations ?? []).find(
        (operation) => operation.type === 'add_layer'
      )
      expect(mouthLayer).toMatchObject({
        type: 'add_layer',
        layer: { name: '张嘴·口腔', visible: false, source: { kind: 'layer_state' } }
      })

      const previews = new LayerPreviewService({ assets: ctx.services.assets })
      const initial = await previews.render({
        documentId: fixture.documentId,
        state: fixture.state,
        operations: null
      })
      const initialRaw = await sharp(ctx.services.assets.openContent(initial.beforeAssetId).bytes)
        .ensureAlpha()
        .raw()
        .toBuffer()

      const untouched = ctx.services.live2dDocuments.get(fixture.documentId)
      const afterClosed = ctx.services.live2dEditRuns.accept(
        fixture.documentId,
        closedCandidate.id,
        untouched.rowVersion,
        IDS
      )
      const afterMouth = ctx.services.live2dEditRuns.accept(
        fixture.documentId,
        mouthCandidate.id,
        afterClosed.rowVersion,
        IDS
      )
      const finalState = live2dLayerDocumentStateSchema.parse(afterMouth.state)
      expect(finalState.layerStates?.map((state) => state.id)).toEqual(['eyes.closed', 'mouth.open'])
      const indexOf = (layerId: string) => finalState.items.findIndex((item) => item.id === layerId)
      expect(indexOf(finalState.layerStates![0]!.showLayerIds[0]!)).toBe(indexOf('eye_right_lash') + 1)
      expect(indexOf('brows')).toBeGreaterThan(indexOf(finalState.layerStates![0]!.showLayerIds[1]!))
      expect(indexOf('glasses')).toBeGreaterThan(indexOf(finalState.layerStates![0]!.showLayerIds[1]!))
      expect(indexOf('bangs')).toBeGreaterThan(indexOf(finalState.layerStates![0]!.showLayerIds[1]!))

      const neutral = await previews.render({
        documentId: fixture.documentId,
        state: finalState,
        operations: null
      })
      const neutralRaw = await sharp(ctx.services.assets.openContent(neutral.beforeAssetId).bytes)
        .ensureAlpha()
        .raw()
        .toBuffer()
      expect(neutralRaw.equals(initialRaw)).toBe(true)

      const closedFrame = await previews.render({
        documentId: fixture.documentId,
        state: finalState,
        operations: null,
        activeLayerStateId: 'eyes.closed'
      })
      const closedBytes = ctx.services.assets.openContent(closedFrame.afterAssetId).bytes
      const { FACIAL_FIXTURE_SAMPLE_POINTS } = await import('../../helpers/live2d-psd-fixture')
      const faceColor = [240, 205, 180, 255]
      expect(await pixelAt(closedBytes, ...FACIAL_FIXTURE_SAMPLE_POINTS.eye_left_iris!)).toEqual(faceColor)
      expect(await pixelAt(closedBytes, ...FACIAL_FIXTURE_SAMPLE_POINTS.eye_right_pupil!)).toEqual(faceColor)
      expect(await pixelAt(closedBytes, ...FACIAL_FIXTURE_SAMPLE_POINTS.eye_left_pupil!)).toEqual(faceColor)
      expect(await pixelAt(closedBytes, 70, 116)).toEqual([30, 20, 20, 255])
      expect(await pixelAt(closedBytes, 170, 116)).toEqual([30, 20, 20, 255])
      expect(await pixelAt(closedBytes, ...FACIAL_FIXTURE_SAMPLE_POINTS.glasses!)).toEqual([36, 44, 60, 255])
      expect(await pixelAt(closedBytes, ...FACIAL_FIXTURE_SAMPLE_POINTS.brows!)).toEqual([66, 44, 32, 255])
      expect(await pixelAt(closedBytes, ...FACIAL_FIXTURE_SAMPLE_POINTS.bangs!)).toEqual([74, 48, 38, 255])
      expect(await pixelAt(closedBytes, ...FACIAL_FIXTURE_SAMPLE_POINTS.mouth_line!)).toEqual([
        196, 82, 92, 255
      ])

      const mouthFrame = await previews.render({
        documentId: fixture.documentId,
        state: finalState,
        operations: null,
        activeLayerStateId: 'mouth.open'
      })
      const mouthBytes = ctx.services.assets.openContent(mouthFrame.afterAssetId).bytes
      expect(await pixelAt(mouthBytes, ...FACIAL_FIXTURE_SAMPLE_POINTS.eye_left_iris!)).toEqual([
        40, 110, 200, 255
      ])
      expect(await pixelAt(mouthBytes, ...FACIAL_FIXTURE_SAMPLE_POINTS.eye_left_highlight!)).toEqual([
        255, 240, 120, 255
      ])
      expect(await pixelAt(mouthBytes, 70, 116)).toEqual([250, 248, 240, 255])
      expect(await pixelAt(mouthBytes, ...FACIAL_FIXTURE_SAMPLE_POINTS.mouth_teeth!)).toEqual([
        110, 30, 44, 255
      ])
      expect(await pixelAt(mouthBytes, ...FACIAL_FIXTURE_SAMPLE_POINTS.mouth_line!)).toEqual(faceColor)
      expect(await pixelAt(mouthBytes, ...FACIAL_FIXTURE_SAMPLE_POINTS.glasses!)).toEqual([36, 44, 60, 255])

      const backToDefault = await previews.render({
        documentId: fixture.documentId,
        state: finalState,
        operations: null,
        activeLayerStateId: null
      })
      const defaultRaw = await sharp(ctx.services.assets.openContent(backToDefault.afterAssetId).bytes)
        .ensureAlpha()
        .raw()
        .toBuffer()
      expect(defaultRaw.equals(initialRaw)).toBe(true)
    } finally {
      await ctx.close()
    }
  })

  it('rejects model requests that hide protected layers instead of writing a candidate', async () => {
    const ctx = await createTestApp()
    try {
      const fixture = await seedFacialFixture(ctx)
      await setFacialPreparation(ctx, fixture, { target: { expressions: [], mouthShapes: 'basic' } })
      await createChatConnection(ctx)
      const lashAsset = fixture.layerAssetIds['eye_left_lash']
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
                hideLayerIds: ['eye_left_white', 'glasses'],
                newLayers: [
                  {
                    role: 'eyes',
                    name: '眼线',
                    bbox: [64, 112, 112, 120],
                    pixelAssetId: lashAsset,
                    previewAssetId: lashAsset
                  }
                ],
                evidence: { summary: '试图隐藏眼镜' }
              }
            ]
          })
        )
      )
      const response = await ctx.app.inject({
        method: 'POST',
        url: `/api/v1/live2d-documents/${fixture.documentId}/layer-state-runs`,
        headers: { ...ctx.auth, 'idempotency-key': 'facial-conflict-run' },
        payload: {
          intent: '生成脸部表情',
          mode: 'facial_expressions',
          basePose: { eyes: 'open', mouth: 'closed' },
          expectedDocumentRowVersion: fixture.document.rowVersion
        }
      })
      expect(response.statusCode).toBe(202)
      const started = response.json<{ agentRunId: string }>()
      const settled = await terminalRun(ctx, started.agentRunId)
      expect(settled.status).toBe('completed')
      await new Promise((resolve) => setTimeout(resolve, 600))
      expect(
        ctx.services.live2dEditRuns
          .listForDocument(fixture.documentId)
          .filter((candidate) => candidate.proposalSchema === LIVE2D_LAYER_STATE_PROPOSAL_SCHEMA)
      ).toHaveLength(0)
    } finally {
      await ctx.close()
    }
  })
})
