import { describe, expect, it, vi } from 'vitest'
import {
  LIVE2D_LAYER_STATE_PROPOSAL_SCHEMA,
  buildFacialExpressionPlan,
  isTerminalRunStatus,
  live2dLayerDocumentStateSchema,
  sha256Hex,
  targetRequirementsSchema
} from '@agent2live/contracts'
import type {
  ChatProvider,
  ChatRequest,
  ChatResult,
  ChatToolCall,
  ImageProvider
} from '@agent2live/providers'
import type { RequestIds } from '../../../src/platform/services/request-ids'
import {
  LIVE2D_LAYERS_AGENT_DEFINITION_VERSION,
  LIVE2D_LAYERS_STATE_ID
} from '../../../src/domains/live2d/layers/agent-definitions'
import { resolveChatSelection } from '../../../src/domains/live2d/preparation/planner'
import { LIVE2D_DOCUMENT_AGENT_SCOPE } from '../../../src/domains/live2d/scope'
import { createTestApp, type TestApp } from '../../helpers/app'
import { png } from '../../helpers/files'
import { seedLive2DM0, type Live2DM0Seed } from '../../helpers/seed-live2d-m0'

const IDS: RequestIds = { requestId: 'layer-state-test', traceId: 'layer-state-test' }

type ChatGenerate = (
  request: ChatRequest,
  context: { requestId: string; signal?: AbortSignal }
) => Promise<ChatResult> | ChatResult

function usage(inputTokens = 10, outputTokens = 10) {
  return { inputTokens, outputTokens }
}

function chatResult(text: string, toolCalls: ChatToolCall[] = []): ChatResult {
  return {
    text,
    model: 'fake-layer-state-chat',
    providerRequestId: null,
    usage: usage(),
    toolCalls
  }
}

function toolCall(id: string, name: string, args: unknown): ChatToolCall {
  return { id, name, argumentsJson: JSON.stringify(args) }
}

function toolMessages(request: ChatRequest): Array<{ text: string; value: Record<string, unknown> | null }> {
  return request.messages
    .filter((message) => message.role === 'tool' && typeof message.content === 'string')
    .map((message) => {
      const text = message.content as string
      let value: Record<string, unknown> | null = null
      try {
        const parsed = JSON.parse(text) as unknown
        value =
          parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
            ? (parsed as Record<string, unknown>)
            : null
      } catch {
        value = null
      }
      return { text, value }
    })
}

function toolOutputAt(
  messages: Array<{ text: string; value: Record<string, unknown> | null }>,
  index: number
): Record<string, unknown> | null {
  const entry = messages[index]
  if (entry?.value?.ok !== true) return null
  const output = entry.value.output
  return output !== null && typeof output === 'object' && !Array.isArray(output)
    ? (output as Record<string, unknown>)
    : null
}

function installProvider(ctx: TestApp, generate: ChatGenerate): void {
  const provider: ChatProvider = {
    kind: 'chat',
    async generate(request, providerContext) {
      return generate(request, providerContext)
    }
  }
  vi.spyOn(ctx.services.providerRegistry, 'chat').mockResolvedValue(provider)
}

async function createChatConnection(ctx: TestApp): Promise<string> {
  const response = await ctx.app.inject({
    method: 'POST',
    url: '/api/v1/providers',
    headers: { ...ctx.auth, 'idempotency-key': 'layer-state-provider' },
    payload: {
      label: 'Layer state chat',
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

async function waitFor<T>(read: () => T | null | Promise<T | null>, timeoutMs = 8_000): Promise<T> {
  const started = Date.now()
  for (;;) {
    const value = await read()
    if (value !== null) return value
    if (Date.now() - started > timeoutMs) throw new Error('condition was not met')
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

async function terminalRun(ctx: TestApp, runId: string) {
  return waitFor(async () => {
    const run = await ctx.services.agent.harness.getRun(runId)
    return run !== null && isTerminalRunStatus(run.status) ? run : null
  })
}

async function seedStateFixture(ctx: TestApp, seed: Live2DM0Seed) {
  const uploadAsset = async (bytes: Buffer, name: string) =>
    (
      await ctx.services.assets.ingestUpload({
        bytes,
        declaredMime: 'image/png',
        originalName: name,
        requestId: IDS.requestId,
        traceId: IDS.traceId
      })
    ).asset
  const baseAsset = await uploadAsset(await png(64, 64, { r: 200, g: 180, b: 170 }), 'base.png')
  const boardAsset = await uploadAsset(await png(64, 64, { r: 80, g: 120, b: 200 }), 'board.png')
  const current = ctx.services.live2dDocuments.get(seed.documentIds.layers)
  const layerState = live2dLayerDocumentStateSchema.parse({
    schema: 'live2d-layer-document/1',
    sourceKind: 'psd_import',
    width: 64,
    height: 64,
    bindingReadyPsdAssetId: baseAsset.id,
    previewSpace: 'layer',
    items: ['body', 'face', 'eyes', 'mouth'].map((role) => ({
      id: `l_${role}`,
      name: role,
      role,
      bbox: [0, 0, 64, 64],
      visible: true,
      opacity: 1,
      blendMode: 'normal',
      previewAssetId: baseAsset.id,
      pixelAssetId: baseAsset.id,
      locked: false
    })),
    layerStates: [] as never,
    validation: { passed: true, blockers: [], warnings: [] }
  })
  const layersDocument = ctx.services.live2dDocuments.patch(
    current.id,
    { state: layerState },
    current.rowVersion,
    IDS
  )
  const preparationInitial = ctx.services.live2dDocuments.get(seed.documentIds.preparation)
  const preparation = ctx.services.live2dDocuments.patch(
    preparationInitial.id,
    {
      state: {
        boardReferenceAssets: [
          { assetId: boardAsset.id, role: 'expression', label: '闭眼参考', expressionKey: 'eyes.closed' }
        ],
        target: targetRequirementsSchema.parse({
          schemaVersion: 'live2d-target-requirements/1',
          bodyRange: 'bust',
          requireHands: false,
          requireFeet: false,
          expressions: ['eyes.closed']
        })
      }
    },
    preparationInitial.rowVersion,
    IDS
  )
  return { baseAsset, boardAsset, layersDocument, preparation }
}

function stateScript(input: { documentId: string; boardAssetId: string }): ChatGenerate {
  return (request) => {
    const tools = toolMessages(request)
    if (tools.length === 0) {
      return chatResult('', [toolCall('state-1', 'board.list', { documentId: input.documentId })])
    }
    if (tools.length === 1) {
      const listed = toolOutputAt(tools, 0)
      if (listed === null) return chatResult('{"schemaVersion":"live2d-layer-state/1","results":[]}')
      return chatResult('', [
        toolCall('state-2', 'board.view', {
          documentId: input.documentId,
          assetId: input.boardAssetId,
          region: [0, 0, 32, 32],
          width: 64,
          height: 64
        })
      ])
    }
    const view = toolOutputAt(tools, 1)
    const viewAssetId = typeof view?.viewAssetId === 'string' ? view.viewAssetId : null
    if (viewAssetId === null) return chatResult('{"schemaVersion":"live2d-layer-state/1","results":[]}')
    return chatResult(
      JSON.stringify({
        schemaVersion: LIVE2D_LAYER_STATE_PROPOSAL_SCHEMA,
        results: [
          {
            id: 'eyes.closed',
            kind: 'add_layer_state',
            label: '闭眼',
            status: 'ready',
            hideLayerIds: ['l_eyes'],
            newLayers: [
              {
                role: 'eyes',
                name: '闭眼',
                bbox: [0, 0, 64, 64],
                pixelAssetId: viewAssetId,
                previewAssetId: viewAssetId
              }
            ],
            evidence: { summary: '使用闭眼参考裁剪生成闭眼层', referenceAssetIds: [input.boardAssetId] }
          },
          {
            id: 'smile',
            kind: 'add_layer_state',
            label: '微笑',
            status: 'failed',
            failureReason: '缺少微笑参考图',
            evidence: { summary: '没有微笑参考' }
          }
        ]
      })
    )
  }
}

describe('live2d layer state run', () => {
  it('uses frozen board references, splits results into independent candidates and accepts only the chosen state', async () => {
    const ctx = await createTestApp()
    try {
      const seed = await seedLive2DM0(ctx)
      const fixture = await seedStateFixture(ctx, seed)
      await createChatConnection(ctx)
      installProvider(
        ctx,
        stateScript({ documentId: fixture.layersDocument.id, boardAssetId: fixture.boardAsset.id })
      )

      const response = await ctx.app.inject({
        method: 'POST',
        url: `/api/v1/live2d-documents/${fixture.layersDocument.id}/layer-state-runs`,
        headers: { ...ctx.auth, 'idempotency-key': 'layer-state-run-1' },
        payload: {
          intent: '生成闭眼和微笑表情',
          expectedDocumentRowVersion: fixture.layersDocument.rowVersion
        }
      })
      expect(response.statusCode).toBe(202)
      const started = response.json<{ agentRunId: string; sessionId: string }>()
      expect(started.agentRunId).toMatch(/^arun_/)

      const run = await ctx.services.agent.harness.getRun(started.agentRunId)
      expect(run?.context).toMatchObject({
        documentKind: 'layers',
        intent: '生成闭眼和微笑表情',
        source: 'agent',
        layerStateReferenceAssetIds: [fixture.boardAsset.id],
        boardReferenceAssets: [
          expect.objectContaining({ assetId: fixture.boardAsset.id, role: 'expression', label: '闭眼参考' })
        ]
      })

      const settled = await terminalRun(ctx, started.agentRunId)
      expect(settled.status).toBe('completed')
      const candidates = await waitFor(() => {
        const items = ctx.services.live2dEditRuns
          .listForDocument(fixture.layersDocument.id)
          .filter((candidate) => candidate.proposalSchema === LIVE2D_LAYER_STATE_PROPOSAL_SCHEMA)
        return items.length === 1 ? items : null
      })
      expect(candidates).toHaveLength(1)
      expect(candidates.every((candidate) => candidate.agentRunId === started.agentRunId)).toBe(true)
      const ready = candidates.find((candidate) => candidate.resultId === 'eyes.closed')!
      expect(ready).toMatchObject({
        status: 'preview_ready',
        candidateState: null,
        intent: '生成闭眼和微笑表情',
        context: expect.objectContaining({ source: 'agent', kind: 'add_layer_state', label: '闭眼' })
      })
      expect(ready.candidateOperations).toMatchObject([
        {
          type: 'add_layer',
          layer: {
            role: 'eyes',
            name: '闭眼',
            visible: false,
            source: expect.objectContaining({
              kind: 'layer_state',
              referenceAssetIds: [fixture.boardAsset.id]
            })
          }
        },
        {
          type: 'add_layer_state',
          state: {
            id: 'eyes.closed',
            label: '闭眼',
            hideLayerIds: ['l_eyes'],
            source: 'agent'
          }
        }
      ])
      expect(ready.beforeAssetIds).toHaveLength(1)
      expect(ready.afterAssetIds).toHaveLength(1)
      expect(ready.beforeAssetIds[0]).not.toBe(ready.afterAssetIds[0])
      expect(candidates.some((candidate) => candidate.resultId === 'smile')).toBe(false)

      const events = await ctx.services.agent.store.readEvents(started.agentRunId, 0)
      const results = events
        .filter((event) => event.kind === 'tool.result')
        .map((event) => JSON.stringify(event.payload))
      expect(results.some((payload) => payload.includes('live2d-board-list/1'))).toBe(true)
      expect(results.some((payload) => payload.includes('live2d-board-view/1'))).toBe(true)

      const untouched = ctx.services.live2dDocuments.get(fixture.layersDocument.id)
      expect(untouched.contentHash).toBe(fixture.layersDocument.contentHash)
      expect(untouched.state.layerStates).toEqual([])

      const accepted = ctx.services.live2dEditRuns.accept(
        fixture.layersDocument.id,
        ready.id,
        untouched.rowVersion,
        IDS
      )
      const acceptedState = live2dLayerDocumentStateSchema.parse(accepted.state)
      expect(acceptedState.layerStates).toEqual([
        expect.objectContaining({
          id: 'eyes.closed',
          label: '闭眼',
          hideLayerIds: ['l_eyes'],
          source: 'agent',
          editRunId: ready.id
        })
      ])
      const stateLayer = acceptedState.items.find((item) => item.source?.kind === 'layer_state')
      expect(stateLayer).toMatchObject({
        visible: false,
        source: expect.objectContaining({ kind: 'layer_state', editRunId: ready.id })
      })
      expect(acceptedState.items.filter((item) => item.id.startsWith('l_'))).toHaveLength(4)
      const afterAccept = ctx.services.live2dEditRuns.listForDocument(fixture.layersDocument.id)
      expect(afterAccept.find((candidate) => candidate.resultId === 'smile')).toBeUndefined()
      expect(afterAccept.find((candidate) => candidate.resultId === 'eyes.closed')?.status).toBe('accepted')
    } finally {
      await ctx.close()
    }
  })
})

async function uploadLayerStateAsset(ctx: TestApp, name: string): Promise<string> {
  const ingested = await ctx.services.assets.ingestUpload({
    bytes: await png(64, 64, { r: 90, g: 100, b: 110 }),
    declaredMime: 'image/png',
    originalName: name,
    requestId: IDS.requestId,
    traceId: IDS.traceId
  })
  return ingested.asset.id
}

function createImageConnection(ctx: TestApp): void {
  ctx.services.providerConnections.create(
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
}

function allowNetworkPermission(ctx: TestApp): void {
  ctx.db.prepare("update permission_policies set decision = 'allow' where capability = 'network'").run()
}

function installImageProvider(ctx: TestApp) {
  const provider: ImageProvider = {
    kind: 'image',
    async generate() {
      const bytes = await png(64, 64, { r: 20, g: 40, b: 60 })
      return {
        model: 'mock-image/1',
        providerRequestId: null,
        images: [{ data: bytes, mimeType: 'image/png', sha256: sha256Hex(bytes), width: 64, height: 64 }]
      }
    }
  }
  return vi.spyOn(ctx.services.providerRegistry, 'image').mockResolvedValue(provider)
}

/** 轮询运行终态，同时自动批准挂起的工具审批，便于验证审批之后的工具执行。 */
async function settleRunWithApprovals(ctx: TestApp, runId: string) {
  return waitFor(async () => {
    const pending = ctx.db
      .prepare(
        "select id from agent_approvals where run_id = ? and status = 'pending' order by created_at asc, id asc limit 1"
      )
      .get(runId) as { id: string } | undefined
    if (pending !== undefined) {
      await ctx.services.agent.harness.decideApproval(pending.id, 'approved')
    }
    const run = await ctx.services.agent.harness.getRun(runId)
    return run !== null && isTerminalRunStatus(run.status) ? run : null
  })
}

function generateAssetScript(input: {
  generateArgs: Record<string, unknown>
  onToolResults?: (tools: Array<{ text: string; value: Record<string, unknown> | null }>) => void
}): ChatGenerate {
  return (request) => {
    const tools = toolMessages(request)
    if (tools.length === 0) {
      return chatResult('', [toolCall('generate-1', 'asset.generate', input.generateArgs)])
    }
    input.onToolResults?.(tools)
    return chatResult(JSON.stringify({ schemaVersion: LIVE2D_LAYER_STATE_PROPOSAL_SCHEMA, results: [] }))
  }
}

async function seedAllowlistContext(
  ctx: TestApp,
  options: { clearReferences?: boolean } = {}
): Promise<{
  seed: Live2DM0Seed
  fixture: Awaited<ReturnType<typeof seedStateFixture>>
  foreignAssetId: string
}> {
  const seed = await seedLive2DM0(ctx)
  const fixture = await seedStateFixture(ctx, seed)
  if (options.clearReferences === true) {
    const preparation = ctx.services.live2dDocuments.get(seed.documentIds.preparation)
    ctx.services.live2dDocuments.patch(
      preparation.id,
      { state: { ...preparation.state, boardReferenceAssets: [] } },
      preparation.rowVersion,
      IDS
    )
  }
  await createChatConnection(ctx)
  createImageConnection(ctx)
  allowNetworkPermission(ctx)
  const foreignAssetId = await uploadLayerStateAsset(ctx, 'foreign.png')
  return { seed, fixture, foreignAssetId }
}

function installGenerateToolProvider(
  ctx: TestApp,
  documentId: string,
  referenceAssetIds: string[]
): () => string {
  let toolResults = ''
  installProvider(
    ctx,
    generateAssetScript({
      generateArgs: {
        documentId,
        prompt: '生成闭眼线稿',
        width: 64,
        height: 64,
        actionKey: 'eyes.closed',
        referenceAssetIds
      },
      onToolResults: (tools) => {
        toolResults = JSON.stringify(tools)
      }
    })
  )
  return () => toolResults
}

async function startFacialRun(
  ctx: TestApp,
  documentId: string,
  rowVersion: number,
  key: string
): Promise<string> {
  const response = await ctx.app.inject({
    method: 'POST',
    url: `/api/v1/live2d-documents/${documentId}/layer-state-runs`,
    headers: { ...ctx.auth, 'idempotency-key': key },
    payload: {
      intent: '生成闭眼表情',
      mode: 'facial_expressions',
      basePose: { eyes: 'open', mouth: 'closed' },
      expectedDocumentRowVersion: rowVersion
    }
  })
  expect(response.statusCode).toBe(202)
  return response.json<{ agentRunId: string }>().agentRunId
}

describe('layer state reference allowlist', () => {
  it('rejects out-of-bounds asset.generate references before the image provider', async () => {
    const ctx = await createTestApp()
    try {
      const { fixture, foreignAssetId } = await seedAllowlistContext(ctx)
      const toolResults = installGenerateToolProvider(ctx, fixture.layersDocument.id, [foreignAssetId])
      const imageSpy = installImageProvider(ctx)
      const runId = await startFacialRun(
        ctx,
        fixture.layersDocument.id,
        fixture.layersDocument.rowVersion,
        'allowlist-out-of-bounds'
      )
      const run = await settleRunWithApprovals(ctx, runId)
      expect(run.status).toBe('completed')
      expect(toolResults()).toContain('ASSET_INVALID')
      expect(imageSpy).not.toHaveBeenCalled()
    } finally {
      await ctx.close()
    }
  })

  it('treats an empty frozen allowlist as no references allowed', async () => {
    const ctx = await createTestApp()
    try {
      const { fixture, foreignAssetId } = await seedAllowlistContext(ctx, { clearReferences: true })
      const toolResults = installGenerateToolProvider(ctx, fixture.layersDocument.id, [foreignAssetId])
      const imageSpy = installImageProvider(ctx)
      const runId = await startFacialRun(
        ctx,
        fixture.layersDocument.id,
        fixture.layersDocument.rowVersion,
        'allowlist-empty'
      )
      const run = await settleRunWithApprovals(ctx, runId)
      expect(run.status).toBe('completed')
      expect(toolResults()).toContain('ASSET_INVALID')
      expect(imageSpy).not.toHaveBeenCalled()
    } finally {
      await ctx.close()
    }
  })

  it('accepts an asset.generate reference listed in the frozen allowlist', async () => {
    const ctx = await createTestApp()
    try {
      const { fixture } = await seedAllowlistContext(ctx)
      const toolResults = installGenerateToolProvider(ctx, fixture.layersDocument.id, [fixture.boardAsset.id])
      const imageSpy = installImageProvider(ctx)
      const runId = await startFacialRun(
        ctx,
        fixture.layersDocument.id,
        fixture.layersDocument.rowVersion,
        'allowlist-listed'
      )
      const run = await settleRunWithApprovals(ctx, runId)
      expect(run.status).toBe('completed')
      expect(toolResults()).not.toContain('ASSET_INVALID')
      expect(imageSpy).toHaveBeenCalledTimes(1)
    } finally {
      await ctx.close()
    }
  })
})

describe('layer state reference allowlist scope', () => {
  it('rejects a facial plan run whose snapshot has no frozen allowlist', async () => {
    const ctx = await createTestApp()
    try {
      const { seed, fixture, foreignAssetId } = await seedAllowlistContext(ctx)
      const toolResults = installGenerateToolProvider(ctx, fixture.layersDocument.id, [foreignAssetId])
      const imageSpy = installImageProvider(ctx)
      const selection = resolveChatSelection(ctx.services.providerConnections)
      if (selection === null) throw new Error('chat selection is missing')
      const facialPlan = buildFacialExpressionPlan({
        entry: 'layers',
        basePose: { eyes: 'open', mouth: 'closed' }
      })
      const run = await ctx.services.agent.harness.createRun({
        definitionId: LIVE2D_LAYERS_STATE_ID,
        definitionVersion: LIVE2D_LAYERS_AGENT_DEFINITION_VERSION,
        scope: { kind: LIVE2D_DOCUMENT_AGENT_SCOPE, id: fixture.layersDocument.id },
        context: {
          projectVersionId: seed.live2dProjectVersionId,
          documentId: fixture.layersDocument.id,
          documentKind: 'layers',
          intent: '生成闭眼表情',
          source: 'agent',
          boardReferenceAssets: [
            {
              assetId: fixture.boardAsset.id,
              role: 'expression',
              label: '闭眼参考',
              expressionKey: 'eyes.closed'
            }
          ],
          facialPlan,
          facialPlanVersion: facialPlan.planVersion,
          baseRowVersion: fixture.layersDocument.rowVersion,
          baseContentHash: fixture.layersDocument.contentHash
        },
        provider: { connectionId: selection.providerConnectionId, modelId: selection.modelId },
        idempotencyKey: 'allowlist-missing'
      })
      const settled = await settleRunWithApprovals(ctx, run.id)
      expect(settled.status).toBe('completed')
      expect(toolResults()).toContain('ASSET_INVALID')
      expect(imageSpy).not.toHaveBeenCalled()
    } finally {
      await ctx.close()
    }
  })

  it('rejects malformed frozen allowlist contexts before the run starts', async () => {
    const ctx = await createTestApp()
    try {
      const { seed, fixture } = await seedAllowlistContext(ctx)
      const selection = resolveChatSelection(ctx.services.providerConnections)
      if (selection === null) throw new Error('chat selection is missing')
      await expect(
        ctx.services.agent.harness.createRun({
          definitionId: LIVE2D_LAYERS_STATE_ID,
          definitionVersion: LIVE2D_LAYERS_AGENT_DEFINITION_VERSION,
          scope: { kind: LIVE2D_DOCUMENT_AGENT_SCOPE, id: fixture.layersDocument.id },
          context: {
            projectVersionId: seed.live2dProjectVersionId,
            documentId: fixture.layersDocument.id,
            documentKind: 'layers',
            intent: '生成闭眼表情',
            source: 'agent',
            layerStateReferenceAssetIds: 'broken'
          },
          provider: { connectionId: selection.providerConnectionId, modelId: selection.modelId },
          idempotencyKey: 'allowlist-malformed'
        })
      ).rejects.toMatchObject({ code: 'REQUEST_INVALID' })
    } finally {
      await ctx.close()
    }
  })
})
