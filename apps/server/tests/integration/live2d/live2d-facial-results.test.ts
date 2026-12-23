import { describe, expect, it, vi } from 'vitest'
import {
  LIVE2D_LAYER_STATE_PROPOSAL_SCHEMA,
  live2dLayerDocumentStateSchema,
  type Live2DFacialPartsView,
  type Live2DFacialExpressionResultDto
} from '@agent2live/contracts'
import type { ChatProvider, ChatResult } from '@agent2live/providers'
import type { RequestIds } from '../../../src/platform/services/request-ids'
import { createTestApp, type TestApp } from '../../helpers/app'
import { seedFacialFixture, setFacialPreparation } from '../../helpers/live2d-facial-scenario'

const IDS: RequestIds = { requestId: 'facial-results-test', traceId: 'facial-results-test' }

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
    model: 'fake-facial-chat',
    providerRequestId: null,
    usage: { inputTokens: 10, outputTokens: 10 }
  }
}

let providerCounter = 0

async function createChatConnection(ctx: TestApp): Promise<void> {
  providerCounter += 1
  const response = await ctx.app.inject({
    method: 'POST',
    url: '/api/v1/providers',
    headers: { ...ctx.auth, 'idempotency-key': `facial-results-provider-${String(providerCounter)}` },
    payload: {
      label: 'Facial results chat',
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

function proposal(results: unknown[]): string {
  return JSON.stringify({ schemaVersion: LIVE2D_LAYER_STATE_PROPOSAL_SCHEMA, results })
}

async function startFacialRun(
  ctx: TestApp,
  documentId: string,
  rowVersion: number,
  idempotencyKey: string,
  actions?: string[]
): Promise<string> {
  const response = await ctx.app.inject({
    method: 'POST',
    url: `/api/v1/live2d-documents/${documentId}/layer-state-runs`,
    headers: { ...ctx.auth, 'idempotency-key': idempotencyKey },
    payload: {
      intent: '生成脸部表情',
      mode: 'facial_expressions',
      basePose: { eyes: 'open', mouth: 'closed' },
      ...(actions === undefined ? {} : { actions }),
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

describe('facial expression per-item results', () => {
  it('records each planned action outcome including missing, unauthorized and candidate results', async () => {
    const ctx = await createTestApp({ facialFeatures: { workbench: true } })
    try {
      const fixture = await seedFacialFixture(ctx)
      await setFacialPreparation(ctx, fixture, {
        target: { expressions: ['微笑'], mouthShapes: 'basic' }
      })
      await createChatConnection(ctx)
      const lashAsset = fixture.layerAssetIds['eye_left_lash']!
      installProvider(ctx, () =>
        chatResult(
          proposal([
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
                  pixelAssetId: lashAsset,
                  previewAssetId: lashAsset
                }
              ],
              evidence: { summary: '闭合双眼' }
            },
            {
              id: 'mouth.open',
              kind: 'add_layer_state',
              label: '张嘴',
              status: 'failed',
              failureReason: '未获授权生成嘴部像素',
              evidence: { summary: '拒绝授权', unauthorized: true }
            }
          ])
        )
      )

      const runId = await startFacialRun(
        ctx,
        fixture.documentId,
        fixture.document.rowVersion,
        'facial-results-run-1'
      )
      const results = await waitForRunResults(ctx, fixture.documentId, runId)
      expect(results.map((item) => item.actionKey)).toEqual([
        'default',
        'eyes.closed',
        'mouth.open',
        'mouth.smile'
      ])
      const byKey = new Map(results.map((item) => [item.actionKey, item]))
      expect(byKey.get('default')).toMatchObject({
        status: 'present',
        stage: 'completed',
        materialSource: 'base',
        candidateId: null
      })
      expect(byKey.get('eyes.closed')).toMatchObject({
        status: 'needs_confirmation',
        stage: 'completed',
        reason: null,
        retryable: false,
        materialSource: 'reference',
        candidateId: expect.stringMatching(/^l2drun_/)
      })
      expect(byKey.get('eyes.closed')?.evidence).toMatchObject({
        hideLayerIds: expect.arrayContaining(['eye_left_lash', 'eye_right_lash']),
        derivedOperationsHash: expect.stringMatching(/^[0-9a-f]{64}$/)
      })
      expect(byKey.get('mouth.open')).toMatchObject({
        status: 'unauthorized',
        stage: 'generation',
        reason: '未获授权生成嘴部像素',
        retryable: true,
        candidateId: null
      })
      expect(byKey.get('mouth.smile')).toMatchObject({
        status: 'failed',
        stage: 'validation',
        reason: '模型未返回该动作结果',
        retryable: true,
        candidateId: null
      })
      const candidate = ctx.services.live2dEditRuns
        .listForDocument(fixture.documentId)
        .find((item) => item.resultId === 'eyes.closed')
      expect(candidate).toBeDefined()
      expect(byKey.get('eyes.closed')?.candidateId).toBe(candidate?.id)
    } finally {
      await ctx.close()
    }
  })

  it('marks duplicate model results for repair without writing candidates', async () => {
    const ctx = await createTestApp({ facialFeatures: { workbench: true } })
    try {
      const fixture = await seedFacialFixture(ctx)
      await setFacialPreparation(ctx, fixture, { target: { expressions: [], mouthShapes: 'basic' } })
      await createChatConnection(ctx)
      const lashAsset = fixture.layerAssetIds['eye_left_lash']!
      const duplicate = {
        id: 'eyes.closed',
        kind: 'add_layer_state',
        label: '闭眼',
        status: 'ready',
        hideLayerIds: ['eye_left_lash'],
        newLayers: [
          {
            role: 'eyes',
            name: '眼线',
            bbox: [64, 112, 112, 120],
            pixelAssetId: lashAsset,
            previewAssetId: lashAsset
          }
        ],
        evidence: { summary: '重复结果' }
      }
      installProvider(ctx, () => chatResult(proposal([duplicate, duplicate])))
      const runId = await startFacialRun(
        ctx,
        fixture.documentId,
        fixture.document.rowVersion,
        'facial-results-duplicate'
      )
      const results = await waitForRunResults(ctx, fixture.documentId, runId)
      const closed = results.find((item) => item.actionKey === 'eyes.closed')
      expect(closed).toMatchObject({
        status: 'needs_repair',
        stage: 'validation',
        reason: '模型返回了重复的动作结果',
        retryable: true,
        candidateId: null
      })
      expect(
        ctx.services.live2dEditRuns
          .listForDocument(fixture.documentId)
          .filter((item) => item.proposalSchema === LIVE2D_LAYER_STATE_PROPOSAL_SCHEMA)
      ).toHaveLength(0)
    } finally {
      await ctx.close()
    }
  })

  it('marks pending items failed when the run itself fails', async () => {
    const ctx = await createTestApp({ facialFeatures: { workbench: true } })
    try {
      const fixture = await seedFacialFixture(ctx)
      await setFacialPreparation(ctx, fixture, { target: { expressions: [], mouthShapes: 'basic' } })
      await createChatConnection(ctx)
      const provider: ChatProvider = {
        kind: 'chat',
        async generate() {
          throw new Error('provider broke')
        }
      }
      vi.spyOn(ctx.services.providerRegistry, 'chat').mockResolvedValue(provider)
      const runId = await startFacialRun(
        ctx,
        fixture.documentId,
        fixture.document.rowVersion,
        'facial-results-failed-run'
      )
      const results = await waitForRunResults(ctx, fixture.documentId, runId)
      expect(results.find((item) => item.actionKey === 'eyes.closed')).toMatchObject({
        status: 'failed',
        stage: 'generation',
        retryable: true
      })
      expect(results.find((item) => item.actionKey === 'mouth.open')).toMatchObject({
        status: 'failed',
        stage: 'generation',
        retryable: true
      })
    } finally {
      await ctx.close()
    }
  })

  it('returns the same run for a repeated idempotency key with the same request', async () => {
    const ctx = await createTestApp({ facialFeatures: { workbench: true } })
    try {
      const fixture = await seedFacialFixture(ctx)
      await setFacialPreparation(ctx, fixture, { target: { expressions: [], mouthShapes: 'basic' } })
      await createChatConnection(ctx)
      installProvider(ctx, () => chatResult(proposal([])))
      const first = await startFacialRun(
        ctx,
        fixture.documentId,
        fixture.document.rowVersion,
        'facial-results-idempotent'
      )
      const second = await startFacialRun(
        ctx,
        fixture.documentId,
        fixture.document.rowVersion,
        'facial-results-idempotent'
      )
      expect(second).toBe(first)
    } finally {
      await ctx.close()
    }
  })
})

describe('facial expression candidate dependencies', () => {
  let dependencyRunCounter = 0

  async function setupTwoCandidates(ctx: TestApp) {
    dependencyRunCounter += 1
    const fixture = await seedFacialFixture(ctx)
    await setFacialPreparation(ctx, fixture, { target: { expressions: [], mouthShapes: 'basic' } })
    await createChatConnection(ctx)
    const lashAsset = fixture.layerAssetIds['eye_left_lash']!
    const mouthInnerAsset = fixture.layerAssetIds['mouth_inner']!
    installProvider(ctx, () =>
      chatResult(
        proposal([
          {
            id: 'eyes.closed',
            kind: 'add_layer_state',
            label: '闭眼',
            status: 'ready',
            hideLayerIds: ['eye_left_lash'],
            newLayers: [
              {
                role: 'eyes',
                name: '眼线',
                bbox: [64, 112, 112, 120],
                pixelAssetId: lashAsset,
                previewAssetId: lashAsset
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
        ])
      )
    )
    const runId = await startFacialRun(
      ctx,
      fixture.documentId,
      fixture.document.rowVersion,
      `facial-dependency-run-${String(dependencyRunCounter)}`
    )
    const candidates = await waitFor(() => {
      const items = ctx.services.live2dEditRuns
        .listForDocument(fixture.documentId)
        .filter((candidate) => candidate.proposalSchema === LIVE2D_LAYER_STATE_PROPOSAL_SCHEMA)
      return items.length === 2 ? items : null
    })
    const closed = candidates.find((candidate) => candidate.resultId === 'eyes.closed')!
    const mouth = candidates.find((candidate) => candidate.resultId === 'mouth.open')!
    return { fixture, runId, closed, mouth }
  }

  it('invalidates facial candidates when a base layer keeps its id but changes pixels', async () => {
    const ctx = await createTestApp({ facialFeatures: { workbench: true } })
    try {
      const { fixture, closed, mouth } = await setupTwoCandidates(ctx)
      const current = ctx.services.live2dDocuments.get(fixture.documentId)
      const parsed = live2dLayerDocumentStateSchema.parse(current.state)
      const replacementAsset = fixture.layerAssetIds['eye_left_white']!
      const modified = live2dLayerDocumentStateSchema.parse({
        ...parsed,
        items: parsed.items.map((item) =>
          item.id === 'eye_left_iris'
            ? { ...item, pixelAssetId: replacementAsset, previewAssetId: replacementAsset }
            : item
        )
      })
      ctx.services.live2dDocuments.patch(fixture.documentId, { state: modified }, current.rowVersion, IDS)
      const listed = ctx.services.live2dEditRuns
        .listForDocument(fixture.documentId)
        .filter((candidate) => candidate.proposalSchema === LIVE2D_LAYER_STATE_PROPOSAL_SCHEMA)
      expect(listed.find((candidate) => candidate.id === closed.id)?.status).toBe('stale')
      expect(listed.find((candidate) => candidate.id === mouth.id)?.status).toBe('stale')
      const latest = ctx.services.live2dDocuments.get(fixture.documentId)
      expect(() =>
        ctx.services.live2dEditRuns.accept(fixture.documentId, closed.id, latest.rowVersion, IDS)
      ).toThrow(expect.objectContaining({ code: 'LIVE2D_EDIT_RUN_STALE' }))
    } finally {
      await ctx.close()
    }
  })

  it('accepts sibling facial candidates in reverse order', async () => {
    const ctx = await createTestApp({ facialFeatures: { workbench: true } })
    try {
      const { fixture, closed, mouth } = await setupTwoCandidates(ctx)
      const before = ctx.services.live2dDocuments.get(fixture.documentId)
      const afterMouth = ctx.services.live2dEditRuns.accept(
        fixture.documentId,
        mouth.id,
        before.rowVersion,
        IDS
      )
      const afterClosed = ctx.services.live2dEditRuns.accept(
        fixture.documentId,
        closed.id,
        afterMouth.rowVersion,
        IDS
      )
      const state = live2dLayerDocumentStateSchema.parse(afterClosed.state)
      expect(state.layerStates?.map((layerState) => layerState.id)).toEqual(['mouth.open', 'eyes.closed'])
      const listed = ctx.services.live2dEditRuns.listForDocument(fixture.documentId)
      expect(listed.find((candidate) => candidate.id === closed.id)?.status).toBe('accepted')
      expect(listed.find((candidate) => candidate.id === mouth.id)?.status).toBe('accepted')
    } finally {
      await ctx.close()
    }
  })

  it('keeps sibling candidates valid after one is accepted and invalidates them when groups are reconfirmed', async () => {
    const ctx = await createTestApp({ facialFeatures: { workbench: true } })
    try {
      const { fixture, closed, mouth } = await setupTwoCandidates(ctx)
      const before = ctx.services.live2dDocuments.get(fixture.documentId)
      const afterClosed = ctx.services.live2dEditRuns.accept(
        fixture.documentId,
        closed.id,
        before.rowVersion,
        IDS
      )
      const listed = ctx.services.live2dEditRuns.listForDocument(fixture.documentId)
      expect(listed.find((candidate) => candidate.id === mouth.id)?.status).toBe('preview_ready')
      const afterMouth = ctx.services.live2dEditRuns.accept(
        fixture.documentId,
        mouth.id,
        afterClosed.rowVersion,
        IDS
      )
      expect(afterMouth.rowVersion).toBeGreaterThan(afterClosed.rowVersion)

      const { fixture: fixture2, closed: closed2, mouth: mouth2 } = await setupTwoCandidates(ctx)
      const partsResponse = await ctx.app.inject({
        method: 'GET',
        url: `/api/v1/live2d-documents/${fixture2.documentId}/facial-parts`,
        headers: ctx.auth
      })
      expect(partsResponse.statusCode).toBe(200)
      const parts = partsResponse.json<Live2DFacialPartsView>()
      const savedResponse = await ctx.app.inject({
        method: 'PUT',
        url: `/api/v1/live2d-documents/${fixture2.documentId}/facial-parts`,
        headers: ctx.auth,
        payload: {
          groups: [
            {
              id: 'eyes.left',
              replaceIds: ['eye_left_white', 'eye_left_iris', 'eye_left_pupil', 'eye_left_highlight']
            }
          ],
          expectedFingerprint: parts.parts.baseFingerprint
        }
      })
      expect(savedResponse.statusCode).toBe(200)
      const saved = savedResponse.json<Live2DFacialPartsView>()
      expect(saved.saved).toBe(true)
      expect(saved.rowVersion).toBe(1)
      expect(saved.parts.groups.find((group) => group.id === 'eyes.left')).toMatchObject({
        confirmedSource: 'user',
        replaceIds: ['eye_left_white', 'eye_left_iris', 'eye_left_pupil', 'eye_left_highlight']
      })
      const stale = ctx.services.live2dEditRuns.listForDocument(fixture2.documentId)
      expect(stale.find((candidate) => candidate.id === closed2.id)?.status).toBe('stale')
      expect(stale.find((candidate) => candidate.id === mouth2.id)?.status).toBe('stale')
    } finally {
      await ctx.close()
    }
  })

  it('recovers a candidate linkage when the result row is missing and re-finalizes idempotently', async () => {
    const ctx = await createTestApp({ facialFeatures: { workbench: true } })
    try {
      const { fixture, runId, closed } = await setupTwoCandidates(ctx)
      await waitForRunResults(ctx, fixture.documentId, runId)
      ctx.db
        .prepare(
          `update live2d_facial_expression_results
           set status = 'pending', stage = 'planning', candidate_id = null, reason = null
           where agent_run_id = ? and action_key = 'eyes.closed'`
        )
        .run(runId)
      await ctx.services.live2dLayerAgent.reconcile()
      const recovered = ctx.services.live2dFacialResults
        .listForRun(runId)
        .find((item) => item.actionKey === 'eyes.closed')
      expect(recovered).toMatchObject({
        status: 'needs_confirmation',
        stage: 'completed',
        candidateId: closed.id
      })
      const candidates = ctx.services.live2dEditRuns
        .listForDocument(fixture.documentId)
        .filter((candidate) => candidate.resultId === 'eyes.closed')
      expect(candidates).toHaveLength(1)
    } finally {
      await ctx.close()
    }
  })
})
