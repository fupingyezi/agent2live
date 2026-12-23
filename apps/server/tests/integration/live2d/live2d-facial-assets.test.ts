import sharp from 'sharp'
import { describe, expect, it, vi } from 'vitest'
import {
  LIVE2D_LAYER_STATE_PROPOSAL_SCHEMA,
  buildFacialExpressionPlan,
  isTerminalRunStatus,
  type BoardExpressionReferenceMeta,
  type Live2DFacialExpressionResultDto
} from '@agent2live/contracts'
import type { ChatProvider, ChatRequest, ChatResult, ChatToolCall } from '@agent2live/providers'
import type { RequestIds } from '../../../src/platform/services/request-ids'
import { prepareFacialPart } from '../../../src/domains/live2d/layers/agent-tools'
import { compositeDocumentRaw, type RawImage } from '../../../src/domains/live2d/layers/facial-assets'
import { createTestApp, type TestApp } from '../../helpers/app'
import { seedFacialFixture, setFacialPreparation } from '../../helpers/live2d-facial-scenario'

const IDS: RequestIds = { requestId: 'facial-assets-test', traceId: 'facial-assets-test' }

async function waitFor<T>(read: () => T | null | Promise<T | null>, timeoutMs = 8_000): Promise<T> {
  const started = Date.now()
  for (;;) {
    const value = await read()
    if (value !== null) return value
    if (Date.now() - started > timeoutMs) throw new Error('condition was not met')
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

function chatResult(text: string, toolCalls: ChatToolCall[] = []): ChatResult {
  return {
    text,
    model: 'fake-facial-assets-chat',
    providerRequestId: null,
    usage: { inputTokens: 10, outputTokens: 10 },
    toolCalls
  }
}

function toolCall(id: string, name: string, args: unknown): ChatToolCall {
  return { id, name, argumentsJson: JSON.stringify(args) }
}

function proposal(results: unknown[]): string {
  return JSON.stringify({ schemaVersion: LIVE2D_LAYER_STATE_PROPOSAL_SCHEMA, results })
}

function toolMessages(request: ChatRequest): Array<{ value: Record<string, unknown> | null }> {
  return request.messages
    .filter((message) => message.role === 'tool' && typeof message.content === 'string')
    .map((message) => {
      let value: Record<string, unknown> | null = null
      try {
        const parsed = JSON.parse(message.content as string) as unknown
        value =
          parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
            ? (parsed as Record<string, unknown>)
            : null
      } catch {
        value = null
      }
      return { value }
    })
}

function toolOutputAt(
  messages: Array<{ value: Record<string, unknown> | null }>,
  index: number
): Record<string, unknown> | null {
  const entry = messages[index]
  if (entry?.value?.ok !== true) return null
  const output = entry.value.output
  return output !== null && typeof output === 'object' && !Array.isArray(output)
    ? (output as Record<string, unknown>)
    : null
}

async function createChatConnection(ctx: TestApp): Promise<void> {
  const response = await ctx.app.inject({
    method: 'POST',
    url: '/api/v1/providers',
    headers: { ...ctx.auth, 'idempotency-key': 'facial-assets-provider' },
    payload: {
      label: 'Facial assets chat',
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

function installProvider(ctx: TestApp, generate: (request: ChatRequest) => ChatResult): void {
  const provider: ChatProvider = {
    kind: 'chat',
    async generate(request) {
      return generate(request)
    }
  }
  vi.spyOn(ctx.services.providerRegistry, 'chat').mockResolvedValue(provider)
}

async function pngOf(raw: RawImage): Promise<Buffer> {
  return sharp(raw.data, { raw: { width: raw.width, height: raw.height, channels: 4 } })
    .png()
    .toBuffer()
}

async function solidPng(width: number, height: number, alpha = 1): Promise<Buffer> {
  return sharp({
    create: { width, height, channels: 4, background: { r: 30, g: 40, b: 50, alpha } }
  })
    .png()
    .toBuffer()
}

function blankRaw(width = 256, height = 256): RawImage {
  return { width, height, data: Buffer.alloc(width * height * 4) }
}

function setPixel(
  image: RawImage,
  x: number,
  y: number,
  color: readonly [number, number, number, number]
): void {
  if (x < 0 || y < 0 || x >= image.width || y >= image.height) return
  const offset = (y * image.width + x) * 4
  image.data[offset] = color[0]
  image.data[offset + 1] = color[1]
  image.data[offset + 2] = color[2]
  image.data[offset + 3] = color[3]
}

function drawEyeLine(image: RawImage, from: number, to: number): void {
  for (let x = from; x <= to; x += 2) {
    setPixel(image, x, 116 + (x % 4 === 0 ? 1 : 0), [30, 20, 20, 255])
  }
}

function drawClosedEyeLines(image: RawImage): void {
  drawEyeLine(image, 66, 110)
  drawEyeLine(image, 146, 190)
}

async function uploadAsset(ctx: TestApp, bytes: Buffer, name: string) {
  const ingested = await ctx.services.assets.ingestUpload({
    bytes,
    declaredMime: 'image/png',
    originalName: name,
    requestId: IDS.requestId,
    traceId: IDS.traceId
  })
  return ingested.asset
}

function metaOf(input: {
  actionKey: string
  mainAssetId: string
  mainContentHash: string
  quality?: BoardExpressionReferenceMeta['quality']
  partAssetIds?: string[]
}): BoardExpressionReferenceMeta {
  return {
    version: 'board-expression-reference/1',
    actionKey: input.actionKey,
    mainAssetId: input.mainAssetId,
    mainContentHash: input.mainContentHash,
    canvas: { width: 256, height: 256 },
    crop: null,
    transform: { scale: 1, offsetX: 0, offsetY: 0, rotationDeg: 0 },
    maskAssetId: null,
    partAssetIds: input.partAssetIds ?? [],
    quality: input.quality ?? { status: 'extractable', reason: null }
  }
}

async function configurePreparation(
  ctx: TestApp,
  fixture: Awaited<ReturnType<typeof seedFacialFixture>>,
  input: {
    mainAssetId: string
    mainContentHash: string
    referenceAssetId: string
    meta: BoardExpressionReferenceMeta
  }
): Promise<void> {
  await setFacialPreparation(ctx, fixture, {
    target: { expressions: [], mouthShapes: 'basic' },
    references: [
      {
        assetId: input.referenceAssetId,
        role: 'expression',
        label: '表情参考 · 闭眼',
        expressionKey: input.meta.actionKey,
        expressionMeta: input.meta
      }
    ]
  })
  const preparation = ctx.services.live2dDocuments.get(fixture.seed.documentIds.preparation)
  ctx.services.live2dDocuments.patch(
    preparation.id,
    {
      state: {
        ...preparation.state,
        boardArtAssetId: input.mainAssetId,
        boardArtContentHash: input.mainContentHash
      }
    },
    preparation.rowVersion,
    IDS
  )
}

async function startFacialRun(
  ctx: TestApp,
  documentId: string,
  rowVersion: number,
  idempotencyKey: string
): Promise<string> {
  const response = await ctx.app.inject({
    method: 'POST',
    url: `/api/v1/live2d-documents/${documentId}/layer-state-runs`,
    headers: { ...ctx.auth, 'idempotency-key': idempotencyKey },
    payload: {
      intent: '生成脸部表情',
      mode: 'facial_expressions',
      basePose: { eyes: 'open', mouth: 'closed' },
      expectedDocumentRowVersion: rowVersion
    }
  })
  expect(response.statusCode).toBe(202)
  return response.json<{ agentRunId: string }>().agentRunId
}

async function waitForRunResults(
  ctx: TestApp,
  documentId: string,
  runId: string
): Promise<Live2DFacialExpressionResultDto[]> {
  return waitFor(async () => {
    const response = await ctx.app.inject({
      method: 'GET',
      url: `/api/v1/live2d-documents/${documentId}/facial-expression-results?runId=${runId}`,
      headers: ctx.auth
    })
    if (response.statusCode !== 200) return null
    const items = response.json<{ items: Live2DFacialExpressionResultDto[] }>().items
    const active = items.filter((item) => item.actionKey !== 'default')
    return active.length > 0 && active.every((item) => item.status !== 'pending' && item.status !== 'running')
      ? items
      : null
  })
}

async function terminalRun(ctx: TestApp, runId: string) {
  return waitFor(async () => {
    const run = await ctx.services.agent.harness.getRun(runId)
    return run !== null && isTerminalRunStatus(run.status) ? run : null
  })
}

function facialPrepareScript(input: {
  documentId: string
  referenceAssetId: string
  onToolOutput?: (output: Record<string, unknown> | null) => void
}): (request: ChatRequest) => ChatResult {
  return (request) => {
    const tools = toolMessages(request)
    if (tools.length === 0) {
      return chatResult('', [
        toolCall('prepare-1', 'facial.prepare', {
          documentId: input.documentId,
          actionKey: 'eyes.closed',
          referenceAssetId: input.referenceAssetId
        })
      ])
    }
    const prepared = toolOutputAt(tools, 0)
    input.onToolOutput?.(prepared)
    const parts = Array.isArray(prepared?.['parts'])
      ? (prepared['parts'] as Array<{
          assetId: string
          previewAssetId: string
          bbox: [number, number, number, number]
          name: string
        }>)
      : []
    return chatResult(
      proposal([
        {
          id: 'eyes.closed',
          kind: 'add_layer_state',
          label: '闭眼',
          status: 'ready',
          hideLayerIds: ['eye_left_lash'],
          newLayers: parts.map((part) => ({
            role: 'eyes',
            name: part.name,
            bbox: part.bbox,
            pixelAssetId: part.assetId,
            previewAssetId: part.previewAssetId
          })),
          evidence: { summary: '使用准备的透明部件', referenceAssetIds: [input.referenceAssetId] }
        },
        {
          id: 'mouth.open',
          kind: 'add_layer_state',
          label: '张嘴',
          status: 'failed',
          failureReason: '缺少嘴部参考',
          evidence: { summary: '缺少嘴部参考' }
        }
      ])
    )
  }
}

describe('facial part preparation reuse', () => {
  it('reuses a verified transparent part with zero image generation calls', async () => {
    const ctx = await createTestApp({ facialFeatures: { workbench: true } })
    try {
      const fixture = await seedFacialFixture(ctx)
      const mainAsset = await uploadAsset(ctx, await solidPng(256, 256), 'main.png')
      const referenceAsset = await uploadAsset(ctx, await solidPng(256, 256), 'reference.png')
      const leftRaw = blankRaw()
      drawEyeLine(leftRaw, 66, 110)
      const rightRaw = blankRaw()
      drawEyeLine(rightRaw, 146, 190)
      const leftPart = await uploadAsset(ctx, await pngOf(leftRaw), 'left-part.png')
      const rightPart = await uploadAsset(ctx, await pngOf(rightRaw), 'right-part.png')
      const meta = metaOf({
        actionKey: 'eyes.closed',
        mainAssetId: mainAsset.id,
        mainContentHash: mainAsset.sha256,
        quality: { status: 'reusable', reason: null },
        partAssetIds: [leftPart.id, rightPart.id]
      })
      await configurePreparation(ctx, fixture, {
        mainAssetId: mainAsset.id,
        mainContentHash: mainAsset.sha256,
        referenceAssetId: referenceAsset.id,
        meta
      })
      await createChatConnection(ctx)
      let toolOutput: Record<string, unknown> | null = null
      installProvider(
        ctx,
        facialPrepareScript({
          documentId: fixture.documentId,
          referenceAssetId: referenceAsset.id,
          onToolOutput: (output) => {
            toolOutput = output
          }
        })
      )
      const imageSpy = vi.spyOn(ctx.services.providerRegistry, 'image')
      const runId = await startFacialRun(
        ctx,
        fixture.documentId,
        fixture.document.rowVersion,
        'facial-assets-reusable'
      )
      const results = await waitForRunResults(ctx, fixture.documentId, runId)
      const closed = results.find((item) => item.actionKey === 'eyes.closed')
      expect(closed).toMatchObject({
        status: 'reused',
        materialSource: 'reused',
        candidateId: expect.stringMatching(/^l2drun_/)
      })
      expect(toolOutput).toMatchObject({
        schemaVersion: 'live2d-facial-prepare/1',
        quality: 'reusable',
        reason: null
      })
      expect((toolOutput as unknown as { parts: unknown[] }).parts).toHaveLength(2)
      const candidate = ctx.services.live2dEditRuns
        .listForDocument(fixture.documentId)
        .find((item) => item.resultId === 'eyes.closed')
      expect(candidate).toBeDefined()
      expect(candidate?.evidence).toMatchObject({
        materialSource: 'reused',
        hideLayerIds: expect.arrayContaining(['eye_shadow', 'eye_right_lash'])
      })
      const addLayers = (candidate?.candidateOperations ?? []).filter(
        (operation) => operation.type === 'add_layer'
      )
      expect(addLayers.map((operation) => operation.layer.name)).toEqual(['闭眼·左眼线', '闭眼·右眼线'])
      expect(imageSpy).not.toHaveBeenCalled()
      expect(results.find((item) => item.actionKey === 'mouth.open')).toMatchObject({
        status: 'failed',
        stage: 'generation',
        reason: '缺少嘴部参考'
      })
    } finally {
      await ctx.close()
    }
  })

  it('extracts transparent line parts from an aligned full-face reference with zero image generation calls', async () => {
    const ctx = await createTestApp({ facialFeatures: { workbench: true } })
    try {
      const fixture = await seedFacialFixture(ctx)
      const openContent = (assetId: string) => ctx.services.assets.openContent(assetId)
      const hideIds = fixture.state.items.filter((item) => item.role === 'eyes').map((item) => item.id)
      const hiddenBase = await compositeDocumentRaw({
        state: fixture.state,
        openContent,
        excludeLayerIds: new Set(hideIds)
      })
      const referenceRaw: RawImage = {
        width: hiddenBase.width,
        height: hiddenBase.height,
        data: Buffer.from(hiddenBase.data)
      }
      drawClosedEyeLines(referenceRaw)
      const mainAsset = await uploadAsset(ctx, await solidPng(256, 256), 'main.png')
      const referenceAsset = await uploadAsset(ctx, await pngOf(referenceRaw), 'reference.png')
      const meta = metaOf({
        actionKey: 'eyes.closed',
        mainAssetId: mainAsset.id,
        mainContentHash: mainAsset.sha256,
        quality: { status: 'extractable', reason: null }
      })
      await configurePreparation(ctx, fixture, {
        mainAssetId: mainAsset.id,
        mainContentHash: mainAsset.sha256,
        referenceAssetId: referenceAsset.id,
        meta
      })
      await createChatConnection(ctx)
      let toolOutput: Record<string, unknown> | null = null
      installProvider(
        ctx,
        facialPrepareScript({
          documentId: fixture.documentId,
          referenceAssetId: referenceAsset.id,
          onToolOutput: (output) => {
            toolOutput = output
          }
        })
      )
      const imageSpy = vi.spyOn(ctx.services.providerRegistry, 'image')
      const runId = await startFacialRun(
        ctx,
        fixture.documentId,
        fixture.document.rowVersion,
        'facial-assets-extract'
      )
      const results = await waitForRunResults(ctx, fixture.documentId, runId)
      const closed = results.find((item) => item.actionKey === 'eyes.closed')
      expect(closed).toMatchObject({
        status: 'reused',
        materialSource: 'reused',
        candidateId: expect.stringMatching(/^l2drun_/)
      })
      expect(toolOutput).toMatchObject({
        schemaVersion: 'live2d-facial-prepare/1',
        quality: 'extractable',
        reason: null,
        parts: expect.arrayContaining([
          expect.objectContaining({ name: '左眼线' }),
          expect.objectContaining({ name: '右眼线' })
        ])
      })
      expect(imageSpy).not.toHaveBeenCalled()
    } finally {
      await ctx.close()
    }
  })

  it('blocks a repeated asset.generate call for an action with prepared parts before approval', async () => {
    const ctx = await createTestApp({ facialFeatures: { workbench: true } })
    try {
      const fixture = await seedFacialFixture(ctx)
      const mainAsset = await uploadAsset(ctx, await solidPng(256, 256), 'main.png')
      const referenceAsset = await uploadAsset(ctx, await solidPng(256, 256), 'reference.png')
      const leftRaw = blankRaw()
      drawEyeLine(leftRaw, 66, 110)
      const rightRaw = blankRaw()
      drawEyeLine(rightRaw, 146, 190)
      const leftPart = await uploadAsset(ctx, await pngOf(leftRaw), 'left-part.png')
      const rightPart = await uploadAsset(ctx, await pngOf(rightRaw), 'right-part.png')
      const meta = metaOf({
        actionKey: 'eyes.closed',
        mainAssetId: mainAsset.id,
        mainContentHash: mainAsset.sha256,
        quality: { status: 'reusable', reason: null },
        partAssetIds: [leftPart.id, rightPart.id]
      })
      await configurePreparation(ctx, fixture, {
        mainAssetId: mainAsset.id,
        mainContentHash: mainAsset.sha256,
        referenceAssetId: referenceAsset.id,
        meta
      })
      await createChatConnection(ctx)
      installProvider(ctx, (request) => {
        const tools = toolMessages(request)
        if (tools.length === 0) {
          return chatResult('', [
            toolCall('prepare-1', 'facial.prepare', {
              documentId: fixture.documentId,
              actionKey: 'eyes.closed',
              referenceAssetId: referenceAsset.id
            })
          ])
        }
        if (tools.length === 1) {
          return chatResult('', [
            toolCall('generate-1', 'asset.generate', {
              documentId: fixture.documentId,
              prompt: '重新生成闭眼线稿',
              width: 48,
              height: 8,
              actionKey: 'eyes.closed',
              referenceAssetIds: [referenceAsset.id]
            })
          ])
        }
        return chatResult(proposal([]))
      })
      const imageSpy = vi.spyOn(ctx.services.providerRegistry, 'image')
      const runId = await startFacialRun(
        ctx,
        fixture.documentId,
        fixture.document.rowVersion,
        'facial-assets-guard'
      )
      const run = await terminalRun(ctx, runId)
      expect(run.status).toBe('completed')
      const events = await ctx.services.agent.store.readEvents(runId, 0)
      const toolResults = events
        .filter((event) => event.kind === 'tool.result')
        .map((event) => JSON.stringify(event.payload))
      expect(toolResults.some((payload) => payload.includes('live2d-facial-prepare/1'))).toBe(true)
      expect(toolResults.some((payload) => payload.includes('TOOL_SCOPE_DENIED'))).toBe(true)
      expect(imageSpy).not.toHaveBeenCalled()
      const approvals = ctx.db
        .prepare('select count(*) as count from agent_approvals where run_id = ?')
        .get(runId)
      expect(approvals).toEqual({ count: 0 })
    } finally {
      await ctx.close()
    }
  })
})

describe('facial part preparation validation', () => {
  it('rejects non-frozen, mismatched, wrong-size and stale references and invalid part assets', async () => {
    const ctx = await createTestApp({ facialFeatures: { workbench: true } })
    try {
      const fixture = await seedFacialFixture(ctx)
      const mainAsset = await uploadAsset(ctx, await solidPng(256, 256), 'main.png')
      const referenceAsset = await uploadAsset(ctx, await solidPng(256, 256), 'reference.png')
      const smallPart = await uploadAsset(ctx, await solidPng(64, 64), 'small.png')
      const meta = metaOf({
        actionKey: 'eyes.closed',
        mainAssetId: mainAsset.id,
        mainContentHash: mainAsset.sha256,
        quality: { status: 'reusable', reason: null },
        partAssetIds: [smallPart.id]
      })
      await configurePreparation(ctx, fixture, {
        mainAssetId: mainAsset.id,
        mainContentHash: mainAsset.sha256,
        referenceAssetId: referenceAsset.id,
        meta
      })
      const deps = {
        documents: ctx.services.live2dDocuments,
        assets: ctx.services.assets
      }
      const facialPlan = buildFacialExpressionPlan({
        entry: 'layers',
        basePose: { eyes: 'open', mouth: 'closed' }
      })
      const snapshot = {
        facialPlan,
        boardReferenceAssets: [
          {
            assetId: referenceAsset.id,
            role: 'expression' as const,
            label: '表情参考 · 闭眼',
            expressionKey: 'eyes.closed',
            expressionMeta: meta
          }
        ]
      }
      await expect(
        prepareFacialPart(
          deps,
          { documentId: fixture.documentId, actionKey: 'eyes.closed', referenceAssetId: referenceAsset.id },
          { facialPlan, boardReferenceAssets: [] },
          { runId: 'run-validation' }
        )
      ).rejects.toMatchObject({ code: 'FACIAL_REFERENCE_NOT_FROZEN' })
      await expect(
        prepareFacialPart(
          deps,
          { documentId: fixture.documentId, actionKey: 'mouth.open', referenceAssetId: referenceAsset.id },
          snapshot,
          { runId: 'run-validation' }
        )
      ).rejects.toMatchObject({ code: 'FACIAL_REFERENCE_MISMATCH' })
      const wrongCanvas = {
        facialPlan,
        boardReferenceAssets: [
          {
            ...snapshot.boardReferenceAssets[0]!,
            expressionMeta: { ...meta, canvas: { width: 128, height: 128 } }
          }
        ]
      }
      await expect(
        prepareFacialPart(
          deps,
          { documentId: fixture.documentId, actionKey: 'eyes.closed', referenceAssetId: referenceAsset.id },
          wrongCanvas,
          { runId: 'run-validation' }
        )
      ).rejects.toMatchObject({ code: 'FACIAL_REFERENCE_INVALID' })
      const staleMain = {
        facialPlan,
        boardReferenceAssets: [
          {
            ...snapshot.boardReferenceAssets[0]!,
            expressionMeta: { ...meta, mainContentHash: 'f'.repeat(64) }
          }
        ]
      }
      await expect(
        prepareFacialPart(
          deps,
          { documentId: fixture.documentId, actionKey: 'eyes.closed', referenceAssetId: referenceAsset.id },
          staleMain,
          { runId: 'run-validation' }
        )
      ).rejects.toMatchObject({ code: 'FACIAL_REFERENCE_STALE' })
      const invalidPart = await prepareFacialPart(
        deps,
        { documentId: fixture.documentId, actionKey: 'eyes.closed', referenceAssetId: referenceAsset.id },
        snapshot,
        { runId: 'run-validation' }
      )
      expect(invalidPart).toMatchObject({
        quality: 'reference_only',
        parts: [],
        reason: expect.stringContaining('尺寸')
      })
    } finally {
      await ctx.close()
    }
  })
})
