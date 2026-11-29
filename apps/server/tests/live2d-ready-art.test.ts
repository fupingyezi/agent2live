import { describe, expect, it } from 'vitest'
import {
  hashCanonical,
  newId,
  type Live2DAuditDto,
  type Live2DEditRunDto,
  type TargetRequirements
} from '@agent2live/contracts'
import type { AgentHarness, CreateRunInput } from '@agent2live/agent-runtime'
import {
  LIVE2D_PREPARATION_PLAN_PROPOSAL_SCHEMA,
  LIVE2D_PREPARATION_READY_ART_ID,
  LIVE2D_PREPARATION_READY_ART_PROPOSAL_SCHEMA,
  preparationPlanOutputSchema
} from '../src/agent/definitions/live2d-preparation'
import type { AppError } from '../src/errors'
import { MAX_IMAGE_BYTES } from '../src/images/validate'
import type { RequestIds } from '../src/services/request-ids'
import {
  buildPreparationSpec,
  preparationPlanHash,
  PreparationPlannerService,
  readPreparationPlan,
  type PreparationSpec
} from '../src/live2d/preparation/planner'
import { ReadyArtService } from '../src/live2d/preparation/ready-art'
import { createTestApp, type TestApp } from './helpers/app'
import { png } from './helpers/files'
import { transparentSingle } from './helpers/live2d-preparation-fixtures'
import { multipartPayload } from './helpers/seed-prompt'
import { seedLive2DM0, type Live2DM0Seed } from './helpers/seed-live2d-m0'

const IDS: RequestIds = { requestId: 'live2d-ready-art-test', traceId: 'live2d-ready-art-test' }

const TARGET: TargetRequirements = {
  schemaVersion: 'live2d-target-requirements/1',
  bodyRange: 'full_body',
  requireHands: true,
  requireFeet: false,
  expressions: ['closed_eyes', 'open_mouth'],
  mouthShapes: 'basic',
  motionRange: 'medium',
  background: 'transparent'
}

interface ProblemJson {
  error: { code: string; details: Record<string, unknown> }
}

interface FakeAgent extends Pick<AgentHarness, 'createRun' | 'getRun'> {
  calls: CreateRunInput[]
}

type OutputFactory = (request: CreateRunInput) => unknown

function thrownError(run: () => unknown): AppError {
  try {
    run()
  } catch (error) {
    return error as AppError
  }
  throw new Error('expected the call to throw')
}

async function rejectionOf(run: () => Promise<unknown>): Promise<AppError> {
  try {
    await run()
  } catch (error) {
    return error as AppError
  }
  throw new Error('expected the call to reject')
}

async function fixture(): Promise<{ ctx: TestApp; seed: Live2DM0Seed }> {
  const ctx = await createTestApp()
  const seed = await seedLive2DM0(ctx)
  return { ctx, seed }
}

function preparationDocument(ctx: TestApp, seed: Live2DM0Seed) {
  return ctx.services.live2dDocuments.get(seed.documentIds.preparation)
}

function proposalOutput(proposalSchema: string, payload: unknown): Record<string, unknown> {
  return { kind: 'proposal', proposalSchema, proposalHash: hashCanonical(payload), payload }
}

function insertCompletedRun(ctx: TestApp, request: CreateRunInput, output: unknown): string {
  const runId = newId('agentRun')
  const sessionId = newId('agentSession')
  const now = ctx.clock.now()
  const document = ctx.services.live2dDocuments.get(request.scope.id)
  ctx.db.prepare('insert into agent_sessions (id, created_at) values (?, ?)').run(sessionId, now)
  ctx.db
    .prepare(
      `insert into agent_runs
       (id, session_id, parent_run_id, definition_id, definition_version, scope_kind, scope_id,
        status, input_hash, context_json, provider_connection_id, provider_model_id, idempotency_key,
        output_json, error_code, created_at, finished_at)
       values (?, ?, null, ?, ?, ?, ?, 'completed', ?, ?, ?, ?, ?, ?, null, ?, ?)`
    )
    .run(
      runId,
      sessionId,
      request.definitionId,
      request.definitionVersion,
      request.scope.kind,
      request.scope.id,
      hashCanonical({ runId, definitionId: request.definitionId, context: request.context }),
      JSON.stringify({
        input: request.context,
        baseHashes: { live2dDocument: document.contentHash },
        snapshotRef: null
      }),
      request.provider?.connectionId ?? null,
      request.provider?.modelId ?? null,
      `idem-${runId}`,
      JSON.stringify(output),
      now,
      now
    )
  return runId
}

/** 运行在本进程内立即完成；真实的运行读取仍走共享 Harness，候选校验因此保持一致。 */
function fakeAgent(ctx: TestApp, outputFor: OutputFactory): FakeAgent {
  const calls: CreateRunInput[] = []
  return {
    calls,
    async createRun(request) {
      calls.push(request)
      const runId = insertCompletedRun(ctx, request, outputFor(request))
      const run = await ctx.services.agent.harness.getRun(runId)
      if (run === null) throw new Error('inserted run missing')
      return run
    },
    getRun: (runId) => ctx.services.agent.harness.getRun(runId)
  }
}

function unusedAgent(): FakeAgent {
  const calls: CreateRunInput[] = []
  return {
    calls,
    async createRun() {
      throw new Error('unexpected agent run')
    },
    async getRun() {
      return null
    }
  }
}

function plannerWith(ctx: TestApp, agent: Pick<AgentHarness, 'createRun' | 'getRun'>) {
  return new PreparationPlannerService({
    db: ctx.db,
    clock: ctx.clock,
    documents: ctx.services.live2dDocuments,
    projects: ctx.services.live2dProjects,
    connections: ctx.services.providerConnections,
    agent
  })
}

function readyArtWith(ctx: TestApp, agent: Pick<AgentHarness, 'createRun' | 'getRun'>) {
  return new ReadyArtService({
    db: ctx.db,
    clock: ctx.clock,
    documents: ctx.services.live2dDocuments,
    projects: ctx.services.live2dProjects,
    editRuns: ctx.services.live2dEditRuns,
    assets: ctx.services.assets,
    connections: ctx.services.providerConnections,
    agent,
    preparation: ctx.services.live2dPreparation
  })
}

function chatConnection(ctx: TestApp): { connectionId: string; modelId: string } {
  const connection = ctx.services.providerConnections.create(
    {
      label: 'Mock chat',
      kind: 'chat',
      adapter: 'mock',
      enabled: true,
      capabilities: {
        schemaVersion: 'provider-capabilities/1',
        chat: { maxImages: 0, maxPromptChars: 20_000, supportsVision: false }
      }
    },
    IDS
  )
  return { connectionId: connection.id, modelId: 'mock-chat' }
}

async function ingestCandidate(ctx: TestApp, color: { r: number; g: number; b: number }): Promise<string> {
  const { asset } = await ctx.services.assets.ingestUpload({
    bytes: await png(512, 896, color),
    declaredMime: 'image/png',
    originalName: `candidate-${color.r}-${color.g}-${color.b}.png`,
    requestId: IDS.requestId,
    traceId: IDS.traceId
  })
  return asset.id
}

async function waitFor<T>(read: () => T | null, timeoutMs = 5_000): Promise<T> {
  const started = Date.now()
  for (;;) {
    const value = read()
    if (value !== null) return value
    if (Date.now() - started > timeoutMs) throw new Error('condition was not met')
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

async function waitForEditRuns(ctx: TestApp, documentId: string, count: number): Promise<Live2DEditRunDto[]> {
  return waitFor(() => {
    const items = ctx.services.live2dEditRuns.listForDocument(documentId)
    return items.length >= count ? items : null
  })
}

function candidateOf(runs: readonly Live2DEditRunDto[], candidateIndex: number): Live2DEditRunDto {
  const run = runs.find((entry) => entry.context.candidateIndex === candidateIndex)
  if (run === undefined) throw new Error(`missing candidate ${candidateIndex}`)
  return run
}

async function waitForAudit(ctx: TestApp, versionId: string, auditId: string): Promise<Live2DAuditDto> {
  return waitFor(() => {
    const audit = ctx.services.live2dPreparation.getAudit(versionId, auditId)
    return audit.status === 'queued' || audit.status === 'running' ? null : audit
  }, 10_000)
}

function operationRows(ctx: TestApp, documentId: string) {
  return ctx.db
    .prepare(
      `select id, source, edit_run_id from live2d_edit_operations
       where document_id = ? order by sequence asc`
    )
    .all(documentId) as Array<{ id: string; source: string; edit_run_id: string | null }>
}

describe('preparation spec planning', () => {
  it('preserves identity, pose, body range, background and negative constraints deterministically', () => {
    const input = { target: TARGET, identityAnchors: ['银色短发', '红色围巾'], notes: '禁止镜头裁切' }
    const spec = buildPreparationSpec(input)

    expect(preparationPlanOutputSchema.safeParse(spec).success).toBe(true)
    expect(spec.target).toEqual(TARGET)
    expect(spec.identityAnchors).toEqual(['银色短发', '红色围巾'])
    expect(JSON.stringify(spec)).toContain('银色短发')

    const pose = spec.promptBlocks.find((block) => block.id === 'pose.body_range')
    expect(pose?.text).toContain('完整全身')
    expect(pose?.text).toContain('双手完整可见')
    const background = spec.promptBlocks.find((block) => block.id === 'background.separation')
    expect(background?.text).toContain('透明')
    expect(spec.promptBlocks.find((block) => block.id === 'source.notes')?.text).toBe('禁止镜头裁切')

    for (const constraint of ['裁切', '拼版', '遮挡', '文字', '道具']) {
      expect(spec.negativeRules.join('\n')).toContain(constraint)
    }

    const repeat = buildPreparationSpec(input)
    expect(preparationPlanHash(repeat)).toBe(preparationPlanHash(spec))

    const changed = buildPreparationSpec({
      ...input,
      target: { ...TARGET, bodyRange: 'bust', background: 'solid' }
    })
    expect(preparationPlanHash(changed)).not.toBe(preparationPlanHash(spec))
    expect(changed.promptBlocks.find((block) => block.id === 'pose.body_range')?.text).toContain('胸像')
    expect(changed.promptBlocks.find((block) => block.id === 'background.separation')?.text).toContain('纯色')
    expect(changed.negativeRules).toContain('禁止透明背景、残留抠图边缘与背景渐变')
  })

  it('stores the deterministic plan once and keeps the hash stable across repeated requests', async () => {
    const { ctx, seed } = await fixture()
    try {
      const planner = plannerWith(ctx, unusedAgent())
      const input = { target: TARGET, identityAnchors: ['银色短发'] }
      const first = await planner.plan(seed.live2dProjectVersionId, input, 'plan-deterministic-1', IDS)
      expect(first.agentRunId).toBeNull()
      expect(first.planHash).toMatch(/^[0-9a-f]{64}$/)

      const document = preparationDocument(ctx, seed)
      expect(document.state.planHash).toBe(first.planHash)
      const plan = readPreparationPlan(document.state)
      expect(plan).not.toBeNull()
      expect(plan?.target).toEqual(TARGET)
      expect(plan?.identityAnchors).toEqual(['银色短发'])
      expect(operationRows(ctx, document.id)).toHaveLength(1)
      expect(operationRows(ctx, document.id)[0]?.source).toBe('manual')

      const replay = await planner.plan(seed.live2dProjectVersionId, input, 'plan-deterministic-1', IDS)
      expect(replay).toEqual(first)
      expect(operationRows(ctx, document.id)).toHaveLength(1)

      const changed = await planner.plan(
        seed.live2dProjectVersionId,
        { target: { ...TARGET, bodyRange: 'half_body' } },
        'plan-deterministic-2',
        IDS
      )
      expect(changed.planHash).not.toBe(first.planHash)
      expect(operationRows(ctx, document.id)).toHaveLength(2)
      expect(readPreparationPlan(preparationDocument(ctx, seed).state)?.target.bodyRange).toBe('half_body')
    } finally {
      await ctx.close()
    }
  })

  it('replaces the deterministic plan with a completed model plan and never records it as a candidate', async () => {
    const { ctx, seed } = await fixture()
    try {
      const connection = chatConnection(ctx)
      const modelPlan: PreparationSpec = {
        ...buildPreparationSpec({ target: TARGET, identityAnchors: ['银色短发'] }),
        identityAnchors: ['银色短发', '红色围巾'],
        summary: '模型细化的规格'
      }
      const agent = fakeAgent(ctx, () => proposalOutput(LIVE2D_PREPARATION_PLAN_PROPOSAL_SCHEMA, modelPlan))
      const planner = plannerWith(ctx, agent)
      const started = await planner.plan(
        seed.live2dProjectVersionId,
        { target: TARGET, identityAnchors: ['银色短发'], model: connection },
        'plan-model-1',
        IDS
      )
      expect(started.agentRunId).toMatch(/^arun_/)
      expect(agent.calls[0]?.context).toMatchObject({ planHash: started.planHash })

      const applied = await waitFor(() =>
        readPreparationPlan(preparationDocument(ctx, seed).state)?.summary === '模型细化的规格'
          ? preparationDocument(ctx, seed)
          : null
      )
      expect(applied.state.planHash).toBe(hashCanonical(modelPlan))
      expect(applied.state.identityAnchors).toEqual(['银色短发', '红色围巾'])
      expect(operationRows(ctx, applied.id)).toHaveLength(2)

      expect(ctx.services.live2dEditRuns.findByAgentRunId(started.agentRunId!)).toBeNull()
      expect(ctx.services.live2dEditRuns.listForDocument(applied.id)).toEqual([])
      const acceptPlan = thrownError(() =>
        ctx.services.live2dEditRuns.accept(applied.id, started.agentRunId!, applied.rowVersion, IDS)
      )
      expect(acceptPlan.code).toBe('RESOURCE_NOT_FOUND')
    } finally {
      await ctx.close()
    }
  })
})

describe('ready-art candidates', () => {
  it('records every generated candidate as its own edit run with before and after assets', async () => {
    const { ctx, seed } = await fixture()
    try {
      const connection = chatConnection(ctx)
      const deterministic = await plannerWith(ctx, unusedAgent()).plan(
        seed.live2dProjectVersionId,
        { target: TARGET, identityAnchors: ['银色短发'] },
        'ready-plan-1',
        IDS
      )
      const assets = [
        await ingestCandidate(ctx, { r: 30, g: 80, b: 160 }),
        await ingestCandidate(ctx, { r: 160, g: 60, b: 40 }),
        await ingestCandidate(ctx, { r: 40, g: 150, b: 90 }),
        await ingestCandidate(ctx, { r: 150, g: 140, b: 30 })
      ]
      const agent = fakeAgent(ctx, (request) => {
        const index = Number(request.context.candidateIndex)
        return proposalOutput(LIVE2D_PREPARATION_READY_ART_PROPOSAL_SCHEMA, {
          schemaVersion: 'live2d-ready-art-generation/1',
          candidates: [{ assetId: assets[index], width: 512, height: 896 }],
          providerVersion: 'mock-image/1'
        })
      })
      const readyArt = readyArtWith(ctx, agent)
      expect(connection.modelId).toBe('mock-chat')

      const document = preparationDocument(ctx, seed)
      const started = []
      for (const candidateIndex of [0, 1, 2]) {
        const result = await readyArt.generateCandidate(
          seed.live2dProjectVersionId,
          { planHash: deterministic.planHash, candidateIndex },
          `ready-run-${candidateIndex}`,
          IDS
        )
        expect(result.agentRunId).toMatch(/^arun_/)
        expect(result.editRunId).toBeNull()
        started.push(result.agentRunId)
      }
      expect(new Set(started).size).toBe(3)

      const runs = await waitForEditRuns(ctx, document.id, 3)
      expect(runs).toHaveLength(3)
      for (const [candidateIndex, assetId] of assets.slice(0, 3).entries()) {
        const run = candidateOf(runs, candidateIndex)
        expect(run).toMatchObject({
          agentRunId: started[candidateIndex],
          documentId: document.id,
          operationSource: 'ai',
          status: 'preview_ready',
          proposalSchema: LIVE2D_PREPARATION_READY_ART_PROPOSAL_SCHEMA,
          baseRowVersion: document.rowVersion,
          baseContentHash: document.contentHash,
          beforeAssetIds: [],
          afterAssetIds: [assetId]
        })
        expect(run.candidateState).toMatchObject({
          planHash: deterministic.planHash,
          target: TARGET,
          layerReadyArtAssetId: assetId
        })
        expect(run.context.candidateIndex).toBe(candidateIndex)
        const runRow = ctx.db
          .prepare('select definition_id from agent_runs where id = ?')
          .get(run.agentRunId) as { definition_id: string }
        expect(runRow.definition_id).toBe(LIVE2D_PREPARATION_READY_ART_ID)
      }

      const first = candidateOf(runs, 0)
      const accepted = ctx.services.live2dEditRuns.accept(document.id, first.id, document.rowVersion, IDS)
      expect(accepted.state.layerReadyArtAssetId).toBe(assets[0])
      const acceptedOperation = operationRows(ctx, document.id).at(-1)
      expect(acceptedOperation).toMatchObject({ source: 'ai', edit_run_id: first.id })

      const second = candidateOf(runs, 1)
      const stale = thrownError(() =>
        ctx.services.live2dEditRuns.accept(document.id, second.id, accepted.rowVersion, IDS)
      )
      expect(stale.code).toBe('LIVE2D_EDIT_RUN_STALE')

      const followUp = await readyArt.generateCandidate(
        seed.live2dProjectVersionId,
        { planHash: deterministic.planHash, candidateIndex: 3 },
        'ready-run-3',
        IDS
      )
      expect(followUp.agentRunId).toMatch(/^arun_/)
      const withFollowUp = await waitForEditRuns(ctx, document.id, 4)
      const third = candidateOf(withFollowUp, 3)
      expect(third.beforeAssetIds).toEqual([assets[0]])
      expect(third.afterAssetIds).toEqual([assets[3]])
    } finally {
      await ctx.close()
    }
  })
})

describe('manual ready-art upload', () => {
  it('writes one manual preparation edit and audits the upload without any model provider', async () => {
    const { ctx, seed } = await fixture()
    try {
      const beforeTarget = preparationDocument(ctx, seed)
      const targetDocument = ctx.services.live2dDocuments.patch(
        beforeTarget.id,
        { state: { ...beforeTarget.state, target: TARGET } },
        beforeTarget.rowVersion,
        IDS
      )
      const readyArt = readyArtWith(ctx, ctx.services.agent.harness)
      const uploaded = await readyArt.uploadReadyArt(
        targetDocument.id,
        { bytes: transparentSingle.bytes, mediaType: 'image/png', originalName: 'ready-art.png' },
        targetDocument.rowVersion,
        'upload-key-1',
        IDS
      )
      expect(uploaded.assetId).toMatch(/^ast_/)
      expect(uploaded.auditId).toMatch(/^l2daud_/)

      const after = preparationDocument(ctx, seed)
      expect(after.state.layerReadyArtAssetId).toBe(uploaded.assetId)
      const operations = operationRows(ctx, after.id)
      expect(operations).toHaveLength(2)
      expect(operations.at(-1)).toMatchObject({ source: 'manual', edit_run_id: null })
      expect(ctx.services.live2dEditRuns.listForDocument(after.id)).toEqual([])

      const audit = await waitForAudit(ctx, seed.live2dProjectVersionId, uploaded.auditId)
      expect(audit.status).toBe('preview_ready')
      expect(audit.subjectAssetId).toBe(uploaded.assetId)
      expect(audit.report?.target).toEqual(TARGET)
      expect(operationRows(ctx, after.id)).toHaveLength(2)

      const wrongType = await rejectionOf(() =>
        readyArt.uploadReadyArt(
          after.id,
          {
            bytes: transparentSingle.bytes,
            mediaType: 'image/webp' as unknown as 'image/png',
            originalName: 'ready-art.webp'
          },
          preparationDocument(ctx, seed).rowVersion,
          'upload-key-2',
          IDS
        )
      )
      expect(wrongType.code).toBe('REQUEST_INVALID')

      const tooLarge = await rejectionOf(() =>
        readyArt.uploadReadyArt(
          after.id,
          {
            bytes: Buffer.alloc(MAX_IMAGE_BYTES + 1),
            mediaType: 'image/png',
            originalName: 'ready-art-large.png'
          },
          preparationDocument(ctx, seed).rowVersion,
          'upload-key-3',
          IDS
        )
      )
      expect(tooLarge.code).toBe('ASSET_TOO_LARGE')

      const secondVersion = ctx.services.live2dProjects.createVersion(
        seed.live2dProjectId,
        { sourceArtVersionId: seed.primaryArtVersionIds[0], allowDuplicateSource: false },
        seed.live2dProjectRowVersion,
        IDS
      )
      const unprepared = ctx.services.live2dProjects
        .listDocuments(secondVersion.id)
        .find((document) => document.kind === 'preparation')!
      const missingTarget = await rejectionOf(() =>
        readyArt.uploadReadyArt(
          unprepared.id,
          { bytes: transparentSingle.bytes, mediaType: 'image/png', originalName: 'no-target.png' },
          unprepared.rowVersion,
          'upload-key-4',
          IDS
        )
      )
      expect(missingTarget.code).toBe('REQUEST_INVALID')
      expect(missingTarget.details).toMatchObject({ reason: 'preparation target is required before upload' })
    } finally {
      await ctx.close()
    }
  })
})

describe('live2d preparation planning and ready-art routes', () => {
  it('starts plan and ready-art runs with 202 without waiting for providers', async () => {
    const { ctx, seed } = await fixture()
    try {
      const document = preparationDocument(ctx, seed)
      const planUrl = `/api/v1/live2d-documents/${document.id}/preparation-plan-runs`

      const missingKey = await ctx.app.inject({
        method: 'POST',
        url: planUrl,
        headers: ctx.auth,
        payload: { target: TARGET }
      })
      expect(missingKey.statusCode).toBe(428)

      const planned = await ctx.app.inject({
        method: 'POST',
        url: planUrl,
        headers: { ...ctx.auth, 'idempotency-key': 'plan-route-0001' },
        payload: { target: TARGET }
      })
      expect(planned.statusCode).toBe(202)
      const plan = planned.json<{ agentRunId: string | null; planHash: string }>()
      expect(plan.agentRunId).toBeNull()
      expect(plan.planHash).toMatch(/^[0-9a-f]{64}$/)
      expect(preparationDocument(ctx, seed).state.planHash).toBe(plan.planHash)

      const layersDocument = ctx.services.live2dDocuments.get(seed.documentIds.layers)
      const wrongKind = await ctx.app.inject({
        method: 'POST',
        url: `/api/v1/live2d-documents/${layersDocument.id}/preparation-plan-runs`,
        headers: { ...ctx.auth, 'idempotency-key': 'plan-route-0002' },
        payload: { target: TARGET }
      })
      expect(wrongKind.statusCode).toBe(400)

      chatConnection(ctx)
      const runsUrl = `/api/v1/live2d-documents/${document.id}/ready-art-runs`
      const started = await ctx.app.inject({
        method: 'POST',
        url: runsUrl,
        headers: { ...ctx.auth, 'idempotency-key': 'ready-route-0001' },
        payload: { planHash: plan.planHash, count: 2 }
      })
      expect(started.statusCode).toBe(202)
      const body = started.json<{
        items: Array<{ candidateIndex: number; agentRunId: string; editRunId: string | null }>
      }>()
      expect(body.items.map((item) => item.candidateIndex)).toEqual([0, 1])
      for (const item of body.items) {
        expect(item.agentRunId).toMatch(/^arun_/)
        expect(item.editRunId).toBeNull()
      }

      const listed = await ctx.app.inject({
        method: 'GET',
        url: `/api/v1/live2d-documents/${document.id}/edit-runs`,
        headers: ctx.auth
      })
      expect(listed.statusCode).toBe(200)
      expect(listed.json<{ items: unknown[] }>().items).toEqual([])
    } finally {
      await ctx.close()
    }
  })

  it('uploads ready art through multipart with If-Match and returns the asset and audit', async () => {
    const { ctx, seed } = await fixture()
    try {
      const current = preparationDocument(ctx, seed)
      const document = ctx.services.live2dDocuments.patch(
        current.id,
        { state: { ...current.state, target: TARGET } },
        current.rowVersion,
        IDS
      )
      const url = `/api/v1/live2d-documents/${document.id}/ready-art-uploads`
      const form = new FormData()
      form.append(
        'file',
        new Blob([new Uint8Array(transparentSingle.bytes)], { type: 'image/png' }),
        'ready-art.png'
      )
      const packed = await multipartPayload(form)

      const noMatch = await ctx.app.inject({
        method: 'POST',
        url,
        headers: { ...ctx.auth, 'idempotency-key': 'upload-route-0001', 'content-type': packed.contentType },
        payload: packed.payload
      })
      expect(noMatch.statusCode).toBe(428)

      const noKey = await ctx.app.inject({
        method: 'POST',
        url,
        headers: { ...ctx.auth, 'if-match': `"${document.rowVersion}"`, 'content-type': packed.contentType },
        payload: packed.payload
      })
      expect(noKey.statusCode).toBe(428)

      const uploaded = await ctx.app.inject({
        method: 'POST',
        url,
        headers: {
          ...ctx.auth,
          'if-match': `"${document.rowVersion}"`,
          'idempotency-key': 'upload-route-0001',
          'content-type': packed.contentType
        },
        payload: packed.payload
      })
      expect(uploaded.statusCode).toBe(202)
      const body = uploaded.json<{ assetId: string; auditId: string }>()
      expect(body.assetId).toMatch(/^ast_/)
      expect(body.auditId).toMatch(/^l2daud_/)
      expect(uploaded.headers.location).toBe(`/api/v1/assets/${body.assetId}`)

      const wrongMedia = new FormData()
      wrongMedia.append(
        'file',
        new Blob([new Uint8Array(transparentSingle.bytes)], { type: 'image/webp' }),
        'ready-art.webp'
      )
      const wrongPacked = await multipartPayload(wrongMedia)
      const rejected = await ctx.app.inject({
        method: 'POST',
        url,
        headers: {
          ...ctx.auth,
          'if-match': `"${preparationDocument(ctx, seed).rowVersion}"`,
          'idempotency-key': 'upload-route-0002',
          'content-type': wrongPacked.contentType
        },
        payload: wrongPacked.payload
      })
      expect(rejected.statusCode).toBe(400)
      expect(rejected.json<ProblemJson>().error.code).toBe('REQUEST_INVALID')
    } finally {
      await ctx.close()
    }
  })
})
