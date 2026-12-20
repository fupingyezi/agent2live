import { describe, expect, it, vi } from 'vitest'
import {
  LIVE2D_LAYER_STATE_PROPOSAL_SCHEMA,
  isTerminalRunStatus,
  live2dLayerDocumentStateSchema,
  targetRequirementsSchema
} from '@agent2live/contracts'
import type { ChatProvider, ChatRequest, ChatResult, ChatToolCall } from '@agent2live/providers'
import type { RequestIds } from '../../../src/platform/services/request-ids'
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
        return items.length === 2 ? items : null
      })
      expect(candidates).toHaveLength(2)
      expect(candidates.every((candidate) => candidate.agentRunId === started.agentRunId)).toBe(true)
      const ready = candidates.find((candidate) => candidate.resultId === 'eyes.closed')!
      const failed = candidates.find((candidate) => candidate.resultId === 'smile')!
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
      expect(failed).toMatchObject({
        status: 'failed',
        candidateOperations: null,
        evidence: expect.objectContaining({ failureReason: '缺少微笑参考图', label: '微笑' })
      })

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
      expect(afterAccept.find((candidate) => candidate.resultId === 'smile')?.status).toBe('failed')
      expect(afterAccept.find((candidate) => candidate.resultId === 'eyes.closed')?.status).toBe('accepted')
    } finally {
      await ctx.close()
    }
  })
})
