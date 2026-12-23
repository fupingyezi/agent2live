import { afterEach, describe, expect, it } from 'vitest'
import {
  LIVE2D_BOARD_GENERATION_SCHEMA,
  hashCanonical,
  newId,
  type Live2DEditRunDto,
  type TargetRequirements
} from '@agent2live/contracts'
import type { AgentHarness, CreateRunInput } from '@agent2live/agent-runtime'
import { AppError } from '../../../src/platform/errors'
import {
  LIVE2D_BOARD_GENERATE_AGENT_ID,
  LIVE2D_PREPARATION_DEFINITION_VERSION
} from '../../../src/domains/live2d/preparation/agent-definitions'
import {
  BoardGenerationService,
  boardGenerationSourceRef
} from '../../../src/domains/live2d/preparation/board-generation'
import { live2dBoardPromptHash } from '../../../src/domains/live2d/preparation/board-prompt'
import type { RequestIds } from '../../../src/platform/services/request-ids'
import { createTestApp, type TestApp } from '../../helpers/app'
import { png } from '../../helpers/files'
import { seedLive2DM0, type Live2DM0Seed } from '../../helpers/seed-live2d-m0'

const IDS: RequestIds = { requestId: 'live2d-preparation-test', traceId: 'live2d-preparation-test' }

const TARGET: TargetRequirements = {
  schemaVersion: 'live2d-target-requirements/1',
  bodyRange: 'full_body',
  requireHands: false,
  requireFeet: false,
  expressions: [],
  mouthShapes: 'basic',
  motionRange: 'medium',
  background: 'transparent'
}

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

interface FakeAgent extends Pick<AgentHarness, 'createRun' | 'getRun'> {
  calls: CreateRunInput[]
}

function thrownError(run: () => unknown): AppError {
  try {
    run()
  } catch (error) {
    return error as AppError
  }
  throw new Error('expected the call to throw')
}

function insertCompletedRun(ctx: TestApp, request: CreateRunInput, output: unknown, runId: string): void {
  const sessionId = request.sessionId ?? newId('agentSession')
  const now = ctx.clock.now()
  const document = ctx.services.live2dDocuments.get(request.scope.id)
  ctx.db.prepare('insert or ignore into agent_sessions (id, created_at) values (?, ?)').run(sessionId, now)
  ctx.db
    .prepare(
      `insert into agent_runs
       (id, session_id, parent_run_id, definition_id, definition_version, scope_kind, scope_id,
        status, input_hash, context_json, provider_connection_id, provider_model_id, idempotency_key,
        output_json, error_code, created_at, finished_at)
       values (?, ?, null, ?, ?, ?, ?, 'completed', ?, ?, null, null, ?, ?, null, ?, ?)`
    )
    .run(
      runId,
      sessionId,
      request.definitionId,
      request.definitionVersion,
      request.scope.kind,
      request.scope.id,
      hashCanonical({ runId, request }),
      JSON.stringify({
        input: request.context,
        baseHashes: { live2dDocument: document.contentHash },
        snapshotRef: null
      }),
      request.idempotencyKey,
      JSON.stringify(output),
      now,
      now
    )
}

function fakeAgent(
  ctx: TestApp,
  outputFor: (request: CreateRunInput, runId: string) => unknown | Promise<unknown>
): FakeAgent {
  const calls: CreateRunInput[] = []
  return {
    calls,
    async createRun(request) {
      calls.push(request)
      const runId = newId('agentRun')
      insertCompletedRun(ctx, request, await outputFor(request, runId), runId)
      const run = await ctx.services.agent.harness.getRun(runId)
      if (run === null) throw new Error('inserted run missing')
      return run
    },
    getRun: (runId) => ctx.services.agent.harness.getRun(runId)
  }
}

async function fixture(): Promise<{ ctx: TestApp; seed: Live2DM0Seed }> {
  const ctx = await createTestApp()
  cleanups.push(() => ctx.close())
  const seed = await seedLive2DM0(ctx)
  return { ctx, seed }
}

function generationService(ctx: TestApp, agent: Pick<AgentHarness, 'createRun' | 'getRun'>) {
  return new BoardGenerationService({
    db: ctx.db,
    clock: ctx.clock,
    projects: ctx.services.live2dProjects,
    documents: ctx.services.live2dDocuments,
    editRuns: ctx.services.live2dEditRuns,
    connections: ctx.services.providerConnections,
    agent
  })
}

async function waitForEditRun(
  ctx: TestApp,
  documentId: string,
  proposalSchema: string
): Promise<Live2DEditRunDto> {
  const end = Date.now() + 5_000
  for (;;) {
    const found = ctx.services.live2dEditRuns
      .listForDocument(documentId)
      .find((run) => run.proposalSchema === proposalSchema)
    if (found) return found
    if (Date.now() > end) throw new Error('edit run was not recorded')
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

function boardAgent(ctx: TestApp, promptHash: string): FakeAgent {
  return fakeAgent(ctx, async (request, runId) => {
    expect(request.definitionId).toBe(LIVE2D_BOARD_GENERATE_AGENT_ID)
    expect(request.definitionVersion).toBe(LIVE2D_PREPARATION_DEFINITION_VERSION)
    const image = await ctx.services.assets.ingestGenerated({
      bytes: await png(512, 896, { r: 12, g: 90, b: 70 }),
      mimeType: 'image/png',
      sourceRef: boardGenerationSourceRef(runId),
      modelRef: 'mock-image/1'
    })
    const payload = {
      schemaVersion: LIVE2D_BOARD_GENERATION_SCHEMA,
      assetId: image.asset.id,
      width: image.asset.width ?? 512,
      height: image.asset.height ?? 896,
      boardReferenceAssets: [],
      promptHash,
      generationSeq: 1,
      providerVersion: 'mock-image/1'
    }
    return {
      kind: 'proposal',
      proposalSchema: LIVE2D_BOARD_GENERATION_SCHEMA,
      proposalHash: hashCanonical(payload),
      payload
    }
  })
}

function enterLayersAfterAcceptance(ctx: TestApp, seed: Live2DM0Seed, documentId: string): void {
  const versionBefore = ctx.services.live2dProjects.getVersion(seed.live2dProjectVersionId)
  const blocked = thrownError(() =>
    ctx.services.live2dProjects.setStage(seed.live2dProjectVersionId, 'layers', versionBefore.rowVersion, IDS)
  )
  expect(blocked.code).toBe('REQUEST_INVALID')
  expect(String(blocked.details.reason)).toContain('preparation must be ready')

  const current = ctx.services.live2dDocuments.get(documentId)
  const candidate = ctx.services.live2dEditRuns
    .listForDocument(documentId)
    .find((run) => run.proposalSchema === LIVE2D_BOARD_GENERATION_SCHEMA)
  if (candidate === undefined) throw new Error('board generation candidate is missing')
  const accepted = ctx.services.live2dEditRuns.accept(current.id, candidate.id, current.rowVersion, IDS)
  expect(accepted.state).toMatchObject({ boardArtAssetId: expect.any(String), ready: true })

  const version = ctx.services.live2dProjects.getVersion(seed.live2dProjectVersionId)
  const conflict = thrownError(() =>
    ctx.services.live2dProjects.setStage(seed.live2dProjectVersionId, 'layers', version.rowVersion - 1, IDS)
  )
  expect(conflict.code).toBe('ROW_VERSION_CONFLICT')

  const moved = ctx.services.live2dProjects.setStage(
    seed.live2dProjectVersionId,
    'layers',
    version.rowVersion,
    IDS
  )
  expect(moved.stage).toBe('layers')
}

describe('live2d preparation board flow', () => {
  it('enters layers after accepting a generated board from the current prompt', async () => {
    const { ctx, seed } = await fixture()
    const document = ctx.services.live2dDocuments.get(seed.documentIds.preparation)
    const prompt = '【主视图】\n银发少女正面主视图，透明背景。'
    const promptHash = live2dBoardPromptHash(prompt)
    const replaced = await ctx.app.inject({
      method: 'PUT',
      url: `/api/v1/live2d-documents/${document.id}/preparation/board-prompt`,
      headers: { ...ctx.auth, 'if-match': String(document.rowVersion) },
      payload: { prompt }
    })
    expect(replaced.statusCode).toBe(200)
    expect(replaced.json<{ state: Record<string, unknown> }>().state).toMatchObject({
      boardPrompt: prompt,
      boardPromptHash: promptHash
    })

    const agent = boardAgent(ctx, promptHash)
    await generationService(ctx, agent).generate(
      document.id,
      { boardPromptHash: promptHash },
      'prep-board-1',
      IDS
    )
    const candidate = await waitForEditRun(ctx, document.id, LIVE2D_BOARD_GENERATION_SCHEMA)
    expect(candidate.candidateState).toMatchObject({ ready: true, boardGenerationCount: 1 })
    enterLayersAfterAcceptance(ctx, seed, document.id)
  })

  it('enters layers from a handwritten prompt after uploading the source artwork', async () => {
    const { ctx, seed } = await fixture()
    const document = ctx.services.live2dDocuments.get(seed.documentIds.preparation)
    const boundary = 'preparation-source-boundary'
    const file = await png(256, 384, { r: 40, g: 80, b: 120 })
    const payload = Buffer.concat([
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="source.png"\r\nContent-Type: image/png\r\n\r\n`
      ),
      file,
      Buffer.from(`\r\n--${boundary}--\r\n`)
    ])
    const uploaded = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/live2d-documents/${document.id}/preparation/source-uploads`,
      headers: {
        ...ctx.auth,
        'content-type': `multipart/form-data; boundary=${boundary}`,
        'if-match': String(document.rowVersion)
      },
      payload
    })
    expect(uploaded.statusCode).toBe(200)
    const uploadBody = uploaded.json<{
      assetId: string
      document: { rowVersion: number; state: Record<string, unknown> }
    }>()
    expect(uploadBody.document.state.source).toMatchObject({
      kind: 'uploaded_asset',
      assetId: uploadBody.assetId
    })

    const prompt = '银发少女正面主视图，透明背景。'
    const promptHash = live2dBoardPromptHash(prompt)
    const replaced = await ctx.app.inject({
      method: 'PUT',
      url: `/api/v1/live2d-documents/${document.id}/preparation/board-prompt`,
      headers: { ...ctx.auth, 'if-match': String(uploadBody.document.rowVersion) },
      payload: { prompt }
    })
    expect(replaced.statusCode).toBe(200)
    expect(replaced.json<{ state: Record<string, unknown> }>().state).toMatchObject({
      boardPrompt: prompt,
      boardPromptHash: promptHash
    })

    const agent = boardAgent(ctx, promptHash)
    await generationService(ctx, agent).generate(
      document.id,
      { boardPromptHash: promptHash },
      'prep-board-uploaded-1',
      IDS
    )
    await waitForEditRun(ctx, document.id, LIVE2D_BOARD_GENERATION_SCHEMA)
    enterLayersAfterAcceptance(ctx, seed, document.id)
  })
})

describe('removed legacy preparation routes', () => {
  it('returns 404 for authenticated requests to removed audit and ready operations', async () => {
    const { ctx, seed } = await fixture()
    const versionId = encodeURIComponent(seed.live2dProjectVersionId)
    const documentId = encodeURIComponent(seed.documentIds.preparation)
    const auditId = 'l2daud_01MAHGD23VAHHCJGT0AVHQG9JR'
    const requests: Array<{
      method: 'GET' | 'POST'
      url: string
      payload?: Record<string, unknown>
      headers?: Record<string, string>
    }> = [
      {
        method: 'POST',
        url: `/api/v1/live2d-project-versions/${versionId}/preparation/audits`,
        payload: { subjectAssetId: seed.primaryArtworkAssetId, target: TARGET },
        headers: { 'idempotency-key': 'removed-audit-create' }
      },
      {
        method: 'GET',
        url: `/api/v1/live2d-project-versions/${versionId}/preparation/audits`
      },
      {
        method: 'GET',
        url: `/api/v1/live2d-project-versions/${versionId}/preparation/audits/${auditId}`
      },
      {
        method: 'POST',
        url: `/api/v1/live2d-project-versions/${versionId}/preparation/audits/${auditId}/decisions`,
        payload: { decision: 'accept_risk', checkIds: ['canvas.bounds'], reason: '确认' }
      },
      {
        method: 'POST',
        url: `/api/v1/live2d-project-versions/${versionId}/preparation/ready`,
        payload: { auditId },
        headers: { 'if-match': '1' }
      },
      {
        method: 'POST',
        url: `/api/v1/live2d-documents/${documentId}/preparation-plan-runs`,
        payload: { target: TARGET },
        headers: { 'idempotency-key': 'removed-plan-run' }
      },
      {
        method: 'POST',
        url: `/api/v1/live2d-documents/${documentId}/ready-art-runs`,
        payload: { planHash: 'a'.repeat(64), count: 2 },
        headers: { 'idempotency-key': 'removed-ready-art-run' }
      },
      {
        method: 'POST',
        url: `/api/v1/live2d-documents/${documentId}/ready-art-uploads`,
        headers: { 'if-match': '1', 'idempotency-key': 'removed-ready-art-upload' }
      }
    ]

    for (const request of requests) {
      const response = await ctx.app.inject({
        method: request.method,
        url: request.url,
        headers: { ...ctx.auth, ...request.headers },
        ...(request.payload === undefined ? {} : { payload: request.payload })
      })
      expect(response.statusCode, `${request.method} ${request.url}`).toBe(404)
      expect(response.json<{ error: { code: string } }>().error.code).toBe('RESOURCE_NOT_FOUND')
    }
  })
})
