import { describe, expect, it } from 'vitest'
import {
  LIVE2D_LAYER_STATE_PROPOSAL_SCHEMA,
  hashCanonical,
  live2dLayerDocumentStateSchema,
  newId,
  type LayerOperation,
  type Live2DEditRunDto
} from '@agent2live/contracts'
import type { AppError } from '../../../src/platform/errors'
import { hashLive2DDocumentState } from '../../../src/domains/live2d/state'
import {
  LIVE2D_LAYERS_AGENT_DEFINITION_VERSION,
  LIVE2D_LAYERS_STATE_ID
} from '../../../src/domains/live2d/layers/agent-definitions'
import type { RequestIds } from '../../../src/platform/services/request-ids'
import { createTestApp, type TestApp } from '../../helpers/app'
import { png } from '../../helpers/files'
import { validLayerDocumentState } from '../../helpers/layer-document-state'
import { seedLive2DM0, type Live2DM0Seed } from '../../helpers/seed-live2d-m0'

const IDS: RequestIds = { requestId: 'live2d-edit-runs-test', traceId: 'live2d-edit-runs-test' }

const DEFINITION_ID = 'live2d.layer.edit'

const DEFINITION_VERSION = '1.0.0'

const PROPOSAL_SCHEMA = 'live2d.layer-edit/1'

interface ProblemJson {
  error: { code: string; details: Record<string, unknown> }
}

interface RecordCandidateInput {
  agentRunId: string
  documentId: string
  definitionId: string
  definitionVersion: string
  baseRowVersion: number
  baseContentHash: string
  intent: string
  operationSource: 'manual' | 'ai'
  proposalSchema: string
  proposalHash: string
  context: Record<string, unknown>
  candidateState: Record<string, unknown>
  beforeAssetIds: string[]
  afterAssetIds: string[]
  evidence: Record<string, unknown>
}

interface InsertRunInput {
  documentId: string
  baseHash: string
  output?: unknown
  status?: 'queued' | 'running' | 'completed'
  definitionId?: string
  definitionVersion?: string
  scopeKind?: string
  scopeId?: string
}

interface RecordForOptions {
  documentId?: string
  candidateState?: Record<string, unknown>
  proposalPayload?: Record<string, unknown>
  operationSource?: 'manual' | 'ai'
  beforeAssetIds?: string[]
  afterAssetIds?: string[]
  definitionId?: string
  proposalSchema?: string
  overrides?: Partial<RecordCandidateInput>
}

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

function proposalOutput(payload: unknown, schema = PROPOSAL_SCHEMA): Record<string, unknown> {
  return { kind: 'proposal', proposalSchema: schema, proposalHash: hashCanonical(payload), payload }
}

function insertAgentRun(ctx: TestApp, input: InsertRunInput): string {
  const runId = newId('agentRun')
  const sessionId = newId('agentSession')
  const now = ctx.clock.now()
  const status = input.status ?? 'completed'
  ctx.db.prepare('insert into agent_sessions (id, created_at) values (?, ?)').run(sessionId, now)
  ctx.db
    .prepare(
      `insert into agent_runs
       (id, session_id, parent_run_id, definition_id, definition_version, scope_kind, scope_id,
        status, input_hash, context_json, provider_connection_id, provider_model_id, idempotency_key,
        output_json, error_code, created_at, finished_at)
       values (?, ?, null, ?, ?, ?, ?, ?, ?, ?, null, null, ?, ?, null, ?, ?)`
    )
    .run(
      runId,
      sessionId,
      input.definitionId ?? DEFINITION_ID,
      input.definitionVersion ?? DEFINITION_VERSION,
      input.scopeKind ?? 'live2dDocument',
      input.scopeId ?? input.documentId,
      status,
      hashCanonical({ run: runId }),
      JSON.stringify({
        input: { documentId: input.documentId },
        baseHashes: { live2dDocument: input.baseHash },
        snapshotRef: null
      }),
      `idem-${runId}`,
      input.output === undefined ? null : JSON.stringify(input.output),
      now,
      status === 'completed' ? now : null
    )
  return runId
}

function candidateInput(
  ctx: TestApp,
  options: {
    agentRunId: string
    documentId: string
    candidateState?: Record<string, unknown>
    proposalPayload?: unknown
    operationSource?: 'manual' | 'ai'
    beforeAssetIds?: string[]
    afterAssetIds?: string[]
    overrides?: Partial<RecordCandidateInput>
  }
): RecordCandidateInput {
  const document = ctx.services.live2dDocuments.get(options.documentId)
  const candidateState = options.candidateState ?? { layers: [{ id: 'face' }] }
  const payload = options.proposalPayload ?? { candidate: candidateState }
  return {
    agentRunId: options.agentRunId,
    documentId: document.id,
    definitionId: DEFINITION_ID,
    definitionVersion: DEFINITION_VERSION,
    baseRowVersion: document.rowVersion,
    baseContentHash: document.contentHash,
    intent: '补全头发图层',
    operationSource: options.operationSource ?? 'ai',
    proposalSchema: PROPOSAL_SCHEMA,
    proposalHash: hashCanonical(payload),
    context: { selection: ['hair'] },
    candidateState,
    beforeAssetIds: options.beforeAssetIds ?? [],
    afterAssetIds: options.afterAssetIds ?? [],
    evidence: { diff: { added: 1 } },
    ...options.overrides
  }
}

async function recordFor(
  ctx: TestApp,
  seed: Live2DM0Seed,
  options: RecordForOptions = {}
): Promise<{
  run: Live2DEditRunDto
  runId: string
  document: ReturnType<TestApp['services']['live2dDocuments']['get']>
  candidateState: Record<string, unknown>
  input: RecordCandidateInput
}> {
  const documentId = options.documentId ?? seed.documentIds.preparation
  const document = ctx.services.live2dDocuments.get(documentId)
  const candidateState = options.candidateState ?? { layers: [{ id: 'face' }] }
  const payload = options.proposalPayload ?? { candidate: candidateState }
  const runId = insertAgentRun(ctx, {
    documentId,
    baseHash: document.contentHash,
    ...(options.definitionId === undefined ? {} : { definitionId: options.definitionId }),
    output: proposalOutput(payload, options.proposalSchema ?? PROPOSAL_SCHEMA)
  })
  const input = candidateInput(ctx, {
    agentRunId: runId,
    documentId,
    candidateState,
    proposalPayload: payload,
    operationSource: options.operationSource ?? 'ai',
    beforeAssetIds: options.beforeAssetIds ?? [],
    afterAssetIds: options.afterAssetIds ?? [],
    overrides: {
      ...(options.definitionId === undefined ? {} : { definitionId: options.definitionId }),
      ...(options.proposalSchema === undefined ? {} : { proposalSchema: options.proposalSchema }),
      ...options.overrides
    }
  })
  const run = await ctx.services.live2dEditRuns.recordCandidate(input)
  return { run, runId, document, candidateState, input }
}

async function ingestImage(ctx: TestApp, color: { r: number; g: number; b: number }): Promise<string> {
  const { asset } = await ctx.services.assets.ingestUpload({
    bytes: await png(64, 64, color),
    declaredMime: 'image/png',
    originalName: 'preview.png',
    requestId: IDS.requestId,
    traceId: IDS.traceId
  })
  return asset.id
}

function auditRows(
  ctx: TestApp,
  action: string
): Array<{
  target_type: string
  target_id: string
  before_hash: string | null
  after_hash: string | null
  metadata_json: string
}> {
  return ctx.db
    .prepare(
      `select target_type, target_id, before_hash, after_hash, metadata_json
       from audit_events where action = ? order by seq`
    )
    .all(action) as Array<{
    target_type: string
    target_id: string
    before_hash: string | null
    after_hash: string | null
    metadata_json: string
  }>
}

function eventsOf(ctx: TestApp, type: string) {
  return ctx.eventStore.listAfter(0).filter((event) => event.type === type)
}

function operationCount(ctx: TestApp, documentId: string): number {
  const row = ctx.db
    .prepare('select count(*) as count from live2d_edit_operations where document_id = ?')
    .get(documentId) as { count: number }
  return row.count
}

describe('live2d edit run service', () => {
  it('accepts schema-valid layer candidates even when internal validation warnings remain', async () => {
    const { ctx, seed } = await fixture()
    try {
      const failedValidation = validLayerDocumentState({
        validation: { passed: false, blockers: ['broken'], warnings: [] }
      })
      const { run, document } = await recordFor(ctx, seed, {
        documentId: seed.documentIds.layers,
        candidateState: failedValidation
      })
      const accepted = ctx.services.live2dEditRuns.accept(
        seed.documentIds.layers,
        run.id,
        document.rowVersion,
        IDS
      )
      expect(accepted.state).toEqual(failedValidation)
      const malformed = await recordFor(ctx, seed, {
        documentId: seed.documentIds.layers,
        candidateState: { schema: 'live2d-layer-document/1', items: [] }
      })
      const malformedError = thrownError(() =>
        ctx.services.live2dEditRuns.accept(
          seed.documentIds.layers,
          malformed.run.id,
          malformed.document.rowVersion,
          IDS
        )
      )
      expect(malformedError.code).toBe('LIVE2D_EDIT_RUN_NOT_READY')
    } finally {
      await ctx.close()
    }
  })

  it('records a completed proposal and accepts it as exactly one ai operation', async () => {
    const { ctx, seed } = await fixture()
    try {
      const beforeAssetId = await ingestImage(ctx, { r: 12, g: 34, b: 56 })
      const afterAssetId = await ingestImage(ctx, { r: 78, g: 90, b: 12 })
      const recordedAt = ctx.clock.now()
      const { run, runId, document, candidateState, input } = await recordFor(ctx, seed, {
        beforeAssetIds: [beforeAssetId],
        afterAssetIds: [afterAssetId]
      })

      expect(run).toMatchObject({
        agentRunId: runId,
        documentId: document.id,
        intent: '补全头发图层',
        operationSource: 'ai',
        status: 'preview_ready',
        proposalSchema: PROPOSAL_SCHEMA,
        proposalHash: hashCanonical({ candidate: candidateState }),
        baseRowVersion: 1,
        baseContentHash: document.contentHash,
        context: { selection: ['hair'] },
        candidateState,
        beforeAssetIds: [beforeAssetId],
        afterAssetIds: [afterAssetId],
        evidence: { diff: { added: 1 } },
        createdAt: recordedAt,
        finishedAt: recordedAt
      })
      expect(typeof run.id).toBe('string')

      const runRow = ctx.db
        .prepare(
          `select agent_run_id, document_id, base_row_version, base_content_hash, intent,
                  operation_source, proposal_schema, proposal_hash, context_json, candidate_state_json,
                  before_asset_ids_json, after_asset_ids_json, evidence_json, status, created_at, finished_at
           from live2d_edit_runs where id = ?`
        )
        .get(run.id as string) as Record<string, unknown>
      expect(runRow).toMatchObject({
        agent_run_id: runId,
        document_id: document.id,
        base_row_version: 1,
        base_content_hash: document.contentHash,
        operation_source: 'ai',
        proposal_schema: PROPOSAL_SCHEMA,
        proposal_hash: input.proposalHash,
        status: 'preview_ready',
        created_at: recordedAt,
        finished_at: recordedAt
      })
      expect(JSON.parse(runRow.candidate_state_json as string)).toEqual(candidateState)
      expect(JSON.parse(runRow.before_asset_ids_json as string)).toEqual([beforeAssetId])
      expect(JSON.parse(runRow.after_asset_ids_json as string)).toEqual([afterAssetId])

      const recordedAudit = auditRows(ctx, 'live2d_edit_run.recorded')
      expect(recordedAudit).toHaveLength(1)
      expect(recordedAudit[0]).toMatchObject({
        target_type: 'live2d_edit_run',
        target_id: run.id
      })
      expect(JSON.parse(recordedAudit[0]!.metadata_json)).toMatchObject({
        agentRunId: runId,
        documentId: document.id,
        live2dProjectVersionId: seed.live2dProjectVersionId,
        proposalSchema: PROPOSAL_SCHEMA,
        proposalHash: input.proposalHash,
        operationSource: 'ai',
        status: 'preview_ready'
      })
      expect(recordedAudit[0]!.metadata_json).not.toContain('candidate')
      expect(recordedAudit[0]!.metadata_json).not.toContain('补全')

      const recordedEvents = eventsOf(ctx, 'live2d.edit_run.recorded')
      expect(recordedEvents).toHaveLength(1)
      expect(recordedEvents[0]).toMatchObject({
        scopeKind: 'project',
        scopeId: seed.live2dProjectId
      })
      expect(recordedEvents[0]?.payload).toMatchObject({
        runId: run.id,
        agentRunId: runId,
        documentId: document.id,
        proposalSchema: PROPOSAL_SCHEMA,
        proposalHash: input.proposalHash,
        status: 'preview_ready'
      })

      ctx.clock.advance(5_000)
      const accepted = ctx.services.live2dEditRuns.accept(
        document.id,
        run.id as string,
        document.rowVersion,
        IDS
      )
      expect(accepted).toEqual({
        ...document,
        state: candidateState,
        contentHash: hashLive2DDocumentState(candidateState),
        updatedAt: ctx.clock.now(),
        rowVersion: 2
      })

      const operations = ctx.services.live2dDocuments.listOperations(document.id)
      expect(operations).toHaveLength(1)
      expect(operations[0]).toMatchObject({
        source: 'ai',
        status: 'applied',
        resultRowVersion: 2,
        createdAt: ctx.clock.now(),
        undoneAt: null
      })
      expect(operationCount(ctx, document.id)).toBe(1)
      const operationRow = ctx.db
        .prepare('select source, edit_run_id from live2d_edit_operations where id = ?')
        .get(operations[0]!.id) as Record<string, unknown>
      expect(operationRow).toEqual({ source: 'ai', edit_run_id: run.id })

      const acceptedRow = ctx.db
        .prepare('select status, finished_at from live2d_edit_runs where id = ?')
        .get(run.id as string) as Record<string, unknown>
      expect(acceptedRow).toEqual({ status: 'accepted', finished_at: ctx.clock.now() })

      const documentAudit = auditRows(ctx, 'live2d_document.updated')
      expect(documentAudit).toHaveLength(1)
      expect(JSON.parse(documentAudit[0]!.metadata_json)).toMatchObject({
        operationSource: 'ai',
        editRunId: run.id,
        operationSequence: 1,
        rowVersion: 2
      })
      const acceptedAudit = auditRows(ctx, 'live2d_edit_run.accepted')
      expect(acceptedAudit).toHaveLength(1)
      expect(acceptedAudit[0]).toMatchObject({
        target_type: 'live2d_edit_run',
        target_id: run.id,
        before_hash: document.contentHash,
        after_hash: hashLive2DDocumentState(candidateState)
      })
      expect(JSON.parse(acceptedAudit[0]!.metadata_json)).toMatchObject({
        agentRunId: runId,
        documentId: document.id,
        proposalSchema: PROPOSAL_SCHEMA,
        proposalHash: input.proposalHash,
        status: 'accepted'
      })

      const documentEvent = eventsOf(ctx, 'live2d.document.updated')[0]
      expect(documentEvent?.payload).toMatchObject({
        documentId: document.id,
        operationSource: 'ai',
        editRunId: run.id,
        rowVersion: 2
      })
      const acceptedEvent = eventsOf(ctx, 'live2d.edit_run.accepted')
      expect(acceptedEvent).toHaveLength(1)
      expect(acceptedEvent[0]?.payload).toMatchObject({
        runId: run.id,
        documentId: document.id,
        status: 'accepted',
        rowVersion: 2
      })
    } finally {
      await ctx.close()
    }
  })

  it('returns the existing candidate when the same completed run is recorded twice', async () => {
    const { ctx, seed } = await fixture()
    try {
      const { run, runId, document, input } = await recordFor(ctx, seed)
      const patched = ctx.services.live2dDocuments.patch(
        document.id,
        { state: { value: 2 } },
        document.rowVersion,
        IDS
      )

      const replay = await ctx.services.live2dEditRuns.recordCandidate({
        ...input,
        ids: { requestId: 'replay-request', traceId: 'replay-trace' }
      })
      expect(replay).toEqual(run)
      expect(replay.id).toBe(run.id)
      expect(ctx.services.live2dDocuments.get(document.id)).toEqual(patched)
      expect(
        ctx.db.prepare('select count(*) as count from live2d_edit_runs where agent_run_id = ?').get(runId)
      ).toEqual({ count: 1 })
      expect(auditRows(ctx, 'live2d_edit_run.recorded')).toHaveLength(1)
      expect(eventsOf(ctx, 'live2d.edit_run.recorded')).toHaveLength(1)
    } finally {
      await ctx.close()
    }
  })

  it('refuses a duplicate run on another document without reusing the candidate', async () => {
    const { ctx, seed } = await fixture()
    try {
      const { run, runId, document } = await recordFor(ctx, seed)

      const sameVersionReplay = await rejectionOf(() =>
        ctx.services.live2dEditRuns.recordCandidate(
          candidateInput(ctx, { agentRunId: runId, documentId: seed.documentIds.layers })
        )
      )
      expect(sameVersionReplay.code).toBe('RESOURCE_NOT_FOUND')
      expect(sameVersionReplay.details).toEqual({ resource: 'live2dEditRun' })

      const secondVersion = ctx.services.live2dProjects.createVersion(
        seed.live2dProjectId,
        { sourceArtVersionId: seed.primaryArtVersionIds[0], allowDuplicateSource: false },
        seed.live2dProjectRowVersion,
        IDS
      )
      const secondPreparation = ctx.services.live2dProjects
        .listDocuments(secondVersion.id)
        .find((entry) => entry.kind === 'preparation')!
      const crossVersionReplay = await rejectionOf(() =>
        ctx.services.live2dEditRuns.recordCandidate(
          candidateInput(ctx, { agentRunId: runId, documentId: secondPreparation.id })
        )
      )
      expect(crossVersionReplay.code).toBe('LIVE2D_VERSION_MISMATCH')
      expect(crossVersionReplay.details).toEqual({
        expectedProjectVersionId: secondVersion.id,
        actualProjectVersionId: seed.live2dProjectVersionId
      })

      expect(ctx.services.live2dEditRuns.listForDocument(document.id)).toEqual([run])
      expect(
        ctx.db.prepare('select count(*) as count from live2d_edit_runs where agent_run_id = ?').get(runId)
      ).toEqual({ count: 1 })
      expect(auditRows(ctx, 'live2d_edit_run.recorded')).toHaveLength(1)
      expect(eventsOf(ctx, 'live2d.edit_run.recorded')).toHaveLength(1)
    } finally {
      await ctx.close()
    }
  })

  it('rejects non-object context and evidence before serializing', async () => {
    const { ctx, seed } = await fixture()
    try {
      const document = ctx.services.live2dDocuments.get(seed.documentIds.preparation)
      const contextRun = insertAgentRun(ctx, {
        documentId: document.id,
        baseHash: document.contentHash,
        output: proposalOutput({ candidate: {} })
      })
      const badContext = await rejectionOf(() =>
        ctx.services.live2dEditRuns.recordCandidate(
          candidateInput(ctx, {
            agentRunId: contextRun,
            documentId: document.id,
            overrides: { context: [] as unknown as Record<string, unknown> }
          })
        )
      )
      expect(badContext.code).toBe('REQUEST_INVALID')
      expect(badContext.details).toEqual({ reason: 'context must be a plain object' })

      const evidenceRun = insertAgentRun(ctx, {
        documentId: document.id,
        baseHash: document.contentHash,
        output: proposalOutput({ candidate: {} })
      })
      const badEvidence = await rejectionOf(() =>
        ctx.services.live2dEditRuns.recordCandidate(
          candidateInput(ctx, {
            agentRunId: evidenceRun,
            documentId: document.id,
            overrides: { evidence: ['diff'] as unknown as Record<string, unknown> }
          })
        )
      )
      expect(badEvidence.code).toBe('REQUEST_INVALID')
      expect(badEvidence.details).toEqual({ reason: 'evidence must be a plain object' })
      expect(ctx.db.prepare('select count(*) as count from live2d_edit_runs').get()).toEqual({ count: 0 })
    } finally {
      await ctx.close()
    }
  })

  it('lists candidates for one document newest first', async () => {
    const { ctx, seed } = await fixture()
    try {
      const first = await recordFor(ctx, seed, { candidateState: { value: 1 } })
      ctx.clock.advance(1_000)
      const second = await recordFor(ctx, seed, { candidateState: { value: 2 } })
      ctx.clock.advance(1_000)
      const other = await recordFor(ctx, seed, {
        documentId: seed.documentIds.layers,
        candidateState: { layers: [] }
      })

      const listed = ctx.services.live2dEditRuns.listForDocument(first.document.id)
      expect(listed.map((run) => run.id)).toEqual([second.run.id, first.run.id])
      expect(listed.every((run) => run.documentId === first.document.id)).toBe(true)
      expect(listed.map((run) => run.candidateState)).toEqual([{ value: 2 }, { value: 1 }])

      expect(ctx.services.live2dEditRuns.listForDocument(other.document.id).map((run) => run.id)).toEqual([
        other.run.id
      ])

      for (const documentId of [newId('live2dDocument'), 'l2ddoc_invalid']) {
        const error = thrownError(() => ctx.services.live2dEditRuns.listForDocument(documentId))
        expect(error.code).toBe('RESOURCE_NOT_FOUND')
        expect(error.details).toEqual({ resource: 'live2dDocument' })
      }
    } finally {
      await ctx.close()
    }
  })

  it('projects a preview candidate as stale after the document base changes', async () => {
    const { ctx, seed } = await fixture()
    try {
      const recorded = await recordFor(ctx, seed, { candidateState: { boardPrompt: '新提示词' } })
      const current = ctx.services.live2dDocuments.get(recorded.document.id)
      ctx.services.live2dDocuments.patch(
        current.id,
        { state: { ...current.state, boardPrompt: '手工修改后的提示词' } },
        current.rowVersion,
        IDS
      )

      expect(ctx.services.live2dEditRuns.listForDocument(current.id)[0]?.status).toBe('stale')
    } finally {
      await ctx.close()
    }
  })

  it('filters candidates by proposal schema and by agent run definition', async () => {
    const { ctx, seed } = await fixture()
    try {
      const importRun = await recordFor(ctx, seed, {
        candidateState: { source: 'import' },
        definitionId: 'live2d.layers.import_psd',
        proposalSchema: 'live2d-layer-document/1'
      })
      ctx.clock.advance(1_000)
      const decomposeRun = await recordFor(ctx, seed, {
        candidateState: { source: 'decompose' },
        definitionId: 'live2d.layers.decompose',
        proposalSchema: 'live2d-layer-decomposition/1'
      })
      ctx.clock.advance(1_000)
      const agentRun = await recordFor(ctx, seed, {
        candidateState: { source: 'agent' },
        definitionId: 'live2d.layers.optimize',
        proposalSchema: 'live2d-layer-agent-proposal/1'
      })

      const documentId = importRun.document.id
      expect(ctx.services.live2dEditRuns.listForDocument(documentId).map((run) => run.id)).toEqual([
        agentRun.run.id,
        decomposeRun.run.id,
        importRun.run.id
      ])
      expect(
        ctx.services.live2dEditRuns
          .listForDocument(documentId, {
            proposalSchemas: ['live2d-layer-document/1', 'live2d-layer-decomposition/1']
          })
          .map((run) => run.id)
      ).toEqual([decomposeRun.run.id, importRun.run.id])
      expect(
        ctx.services.live2dEditRuns
          .listForDocument(documentId, { definitionIds: ['live2d.layers.optimize'] })
          .map((run) => run.id)
      ).toEqual([agentRun.run.id])
      expect(
        ctx.services.live2dEditRuns.listForDocument(documentId, { proposalSchemas: [], definitionIds: [] })
      ).toHaveLength(3)
    } finally {
      await ctx.close()
    }
  })

  it('always records one operation for a manual-source candidate even when the hash is unchanged', async () => {
    const { ctx, seed } = await fixture()
    try {
      const initial = ctx.services.live2dDocuments.get(seed.documentIds.preparation)
      const { run, document } = await recordFor(ctx, seed, {
        candidateState: {},
        proposalPayload: {},
        operationSource: 'manual'
      })
      expect(run.operationSource).toBe('manual')

      const accepted = ctx.services.live2dEditRuns.accept(
        document.id,
        run.id as string,
        document.rowVersion,
        IDS
      )
      expect(accepted).toMatchObject({
        state: {},
        contentHash: initial.contentHash,
        rowVersion: 2
      })
      const operations = ctx.services.live2dDocuments.listOperations(document.id)
      expect(operations).toHaveLength(1)
      expect(operations[0]).toMatchObject({ source: 'manual', status: 'applied', resultRowVersion: 2 })
      const operationRow = ctx.db
        .prepare('select before_hash, after_hash, edit_run_id from live2d_edit_operations where id = ?')
        .get(operations[0]!.id) as Record<string, unknown>
      expect(operationRow).toEqual({
        before_hash: initial.contentHash,
        after_hash: initial.contentHash,
        edit_run_id: run.id
      })
    } finally {
      await ctx.close()
    }
  })

  it('rejects a candidate without touching the document', async () => {
    const { ctx, seed } = await fixture()
    try {
      const { run, document } = await recordFor(ctx, seed)
      ctx.clock.advance(1_000)
      const rejected = ctx.services.live2dEditRuns.reject(document.id, run.id as string, IDS)
      expect(rejected).toMatchObject({
        id: run.id,
        status: 'rejected',
        finishedAt: ctx.clock.now(),
        proposalSchema: PROPOSAL_SCHEMA,
        candidateState: run.candidateState
      })
      expect(ctx.services.live2dDocuments.get(document.id)).toEqual(document)
      expect(operationCount(ctx, document.id)).toBe(0)
      expect(auditRows(ctx, 'live2d_document.updated')).toHaveLength(0)
      const rejectedAudit = auditRows(ctx, 'live2d_edit_run.rejected')
      expect(rejectedAudit).toHaveLength(1)
      expect(JSON.parse(rejectedAudit[0]!.metadata_json)).toMatchObject({
        agentRunId: run.agentRunId,
        documentId: document.id,
        status: 'rejected'
      })
      const rejectedEvents = eventsOf(ctx, 'live2d.edit_run.rejected')
      expect(rejectedEvents).toHaveLength(1)
      expect(rejectedEvents[0]?.payload).toMatchObject({ runId: run.id, status: 'rejected' })

      const afterReject = thrownError(() =>
        ctx.services.live2dEditRuns.accept(document.id, run.id as string, document.rowVersion, IDS)
      )
      expect(afterReject.code).toBe('LIVE2D_EDIT_RUN_NOT_READY')
      expect(afterReject.details).toEqual({ runId: run.id, status: 'rejected' })
      const rejectAgain = thrownError(() =>
        ctx.services.live2dEditRuns.reject(document.id, run.id as string, IDS)
      )
      expect(rejectAgain.code).toBe('LIVE2D_EDIT_RUN_NOT_READY')
      expect(rejectAgain.details).toEqual({ runId: run.id, status: 'rejected' })
    } finally {
      await ctx.close()
    }
  })

  it('rejects runs that are missing, unfinished, or not proposal output', async () => {
    const { ctx, seed } = await fixture()
    try {
      const document = ctx.services.live2dDocuments.get(seed.documentIds.preparation)
      const missing = await rejectionOf(() =>
        ctx.services.live2dEditRuns.recordCandidate(
          candidateInput(ctx, { agentRunId: newId('agentRun'), documentId: document.id })
        )
      )
      expect(missing.code).toBe('RESOURCE_NOT_FOUND')
      expect(missing.details).toEqual({ resource: 'agentRun' })

      const malformed = await rejectionOf(() =>
        ctx.services.live2dEditRuns.recordCandidate(
          candidateInput(ctx, { agentRunId: 'arun_invalid', documentId: document.id })
        )
      )
      expect(malformed.code).toBe('RESOURCE_NOT_FOUND')
      expect(malformed.details).toEqual({ resource: 'agentRun' })

      const missingDocRun = insertAgentRun(ctx, {
        documentId: document.id,
        baseHash: document.contentHash,
        output: proposalOutput({ candidate: {} })
      })
      const missingDocument = await rejectionOf(() =>
        ctx.services.live2dEditRuns.recordCandidate({
          ...candidateInput(ctx, {
            agentRunId: missingDocRun,
            documentId: document.id,
            candidateState: {},
            proposalPayload: { candidate: {} }
          }),
          documentId: newId('live2dDocument')
        })
      )
      expect(missingDocument.code).toBe('RESOURCE_NOT_FOUND')
      expect(missingDocument.details).toEqual({ resource: 'live2dDocument' })

      const runningId = insertAgentRun(ctx, {
        documentId: document.id,
        baseHash: document.contentHash,
        status: 'running',
        output: proposalOutput({ candidate: {} })
      })
      const unfinished = await rejectionOf(() =>
        ctx.services.live2dEditRuns.recordCandidate(
          candidateInput(ctx, { agentRunId: runningId, documentId: document.id })
        )
      )
      expect(unfinished.code).toBe('REQUEST_INVALID')
      expect(unfinished.details).toEqual({ reason: 'agent run is not completed' })

      const messageId = insertAgentRun(ctx, {
        documentId: document.id,
        baseHash: document.contentHash,
        output: { kind: 'assistant.message', text: 'done', toolCalls: [], requestHash: 'a'.repeat(64) }
      })
      const message = await rejectionOf(() =>
        ctx.services.live2dEditRuns.recordCandidate(
          candidateInput(ctx, { agentRunId: messageId, documentId: document.id })
        )
      )
      expect(message.code).toBe('REQUEST_INVALID')
      expect(message.details).toEqual({ reason: 'agent run output is not a proposal' })

      const childId = insertAgentRun(ctx, {
        documentId: document.id,
        baseHash: document.contentHash,
        output: {
          kind: 'child.result',
          resultSchema: 'child/1',
          resultHash: 'b'.repeat(64),
          payload: {}
        }
      })
      const child = await rejectionOf(() =>
        ctx.services.live2dEditRuns.recordCandidate(
          candidateInput(ctx, { agentRunId: childId, documentId: document.id })
        )
      )
      expect(child.code).toBe('REQUEST_INVALID')
      expect(child.details).toEqual({ reason: 'agent run output is not a proposal' })
    } finally {
      await ctx.close()
    }
  })

  it('rejects candidates whose run scope, definition or proposal do not match', async () => {
    const { ctx, seed } = await fixture()
    try {
      const document = ctx.services.live2dDocuments.get(seed.documentIds.preparation)

      const wrongScopeKindRun = insertAgentRun(ctx, {
        documentId: document.id,
        baseHash: document.contentHash,
        scopeKind: 'artProject',
        scopeId: seed.primaryProjectId,
        output: proposalOutput({ candidate: {} })
      })
      const wrongScopeKind = await rejectionOf(() =>
        ctx.services.live2dEditRuns.recordCandidate(
          candidateInput(ctx, { agentRunId: wrongScopeKindRun, documentId: document.id })
        )
      )
      expect(wrongScopeKind.code).toBe('REQUEST_INVALID')
      expect(wrongScopeKind.details).toEqual({ reason: 'agent run scope does not match document' })

      const otherDocumentId = seed.documentIds.layers
      const wrongScopeIdRun = insertAgentRun(ctx, {
        documentId: document.id,
        baseHash: document.contentHash,
        scopeId: otherDocumentId,
        output: proposalOutput({ candidate: {} })
      })
      const wrongScopeId = await rejectionOf(() =>
        ctx.services.live2dEditRuns.recordCandidate(
          candidateInput(ctx, { agentRunId: wrongScopeIdRun, documentId: document.id })
        )
      )
      expect(wrongScopeId.code).toBe('REQUEST_INVALID')
      expect(wrongScopeId.details).toEqual({ reason: 'agent run scope does not match document' })

      const wrongDefinitionRun = insertAgentRun(ctx, {
        documentId: document.id,
        baseHash: document.contentHash,
        definitionId: 'other.definition',
        output: proposalOutput({ candidate: {} })
      })
      const wrongDefinition = await rejectionOf(() =>
        ctx.services.live2dEditRuns.recordCandidate(
          candidateInput(ctx, { agentRunId: wrongDefinitionRun, documentId: document.id })
        )
      )
      expect(wrongDefinition.code).toBe('REQUEST_INVALID')
      expect(wrongDefinition.details).toEqual({ reason: 'agent run definition does not match' })

      const wrongVersionRun = insertAgentRun(ctx, {
        documentId: document.id,
        baseHash: document.contentHash,
        definitionVersion: '9.9.9',
        output: proposalOutput({ candidate: {} })
      })
      const wrongVersion = await rejectionOf(() =>
        ctx.services.live2dEditRuns.recordCandidate(
          candidateInput(ctx, { agentRunId: wrongVersionRun, documentId: document.id })
        )
      )
      expect(wrongVersion.code).toBe('REQUEST_INVALID')
      expect(wrongVersion.details).toEqual({ reason: 'agent run definition does not match' })

      const schemaRun = insertAgentRun(ctx, {
        documentId: document.id,
        baseHash: document.contentHash,
        output: proposalOutput({ candidate: {} })
      })
      const wrongSchema = await rejectionOf(() =>
        ctx.services.live2dEditRuns.recordCandidate(
          candidateInput(ctx, {
            agentRunId: schemaRun,
            documentId: document.id,
            overrides: { proposalSchema: 'other.proposal/1' }
          })
        )
      )
      expect(wrongSchema.code).toBe('REQUEST_INVALID')
      expect(wrongSchema.details).toEqual({ reason: 'proposal schema does not match' })

      const hashRun = insertAgentRun(ctx, {
        documentId: document.id,
        baseHash: document.contentHash,
        output: proposalOutput({ candidate: {} })
      })
      const wrongHash = await rejectionOf(() =>
        ctx.services.live2dEditRuns.recordCandidate(
          candidateInput(ctx, {
            agentRunId: hashRun,
            documentId: document.id,
            overrides: { proposalHash: hashCanonical({ tampered: true }) }
          })
        )
      )
      expect(wrongHash.code).toBe('REQUEST_INVALID')
      expect(wrongHash.details).toEqual({ reason: 'proposal hash does not match' })

      const tamperedOutputRun = insertAgentRun(ctx, {
        documentId: document.id,
        baseHash: document.contentHash,
        output: { ...proposalOutput({ candidate: {} }), proposalHash: hashCanonical({ tampered: true }) }
      })
      const tamperedOutput = await rejectionOf(() =>
        ctx.services.live2dEditRuns.recordCandidate(
          candidateInput(ctx, { agentRunId: tamperedOutputRun, documentId: document.id })
        )
      )
      expect(tamperedOutput.code).toBe('REQUEST_INVALID')
      expect(tamperedOutput.details).toEqual({ reason: 'proposal hash does not match' })

      const otherBaseRun = insertAgentRun(ctx, {
        documentId: document.id,
        baseHash: 'b'.repeat(64),
        output: proposalOutput({ candidate: {} })
      })
      const otherBase = await rejectionOf(() =>
        ctx.services.live2dEditRuns.recordCandidate(
          candidateInput(ctx, {
            agentRunId: otherBaseRun,
            documentId: document.id,
            candidateState: {},
            proposalPayload: { candidate: {} }
          })
        )
      )
      expect(otherBase.code).toBe('REQUEST_INVALID')
      expect(otherBase.details).toEqual({ reason: 'base content hash does not match agent run' })
    } finally {
      await ctx.close()
    }
  })

  it('returns LIVE2D_EDIT_RUN_STALE when the document base moved after the run', async () => {
    const { ctx, seed } = await fixture()
    try {
      const { run, document } = await recordFor(ctx, seed)
      const patched = ctx.services.live2dDocuments.patch(
        document.id,
        { state: { value: 2 } },
        document.rowVersion,
        IDS
      )
      const acceptError = thrownError(() =>
        ctx.services.live2dEditRuns.accept(document.id, run.id as string, patched.rowVersion, IDS)
      )
      expect(acceptError.code).toBe('LIVE2D_EDIT_RUN_STALE')
      expect(acceptError.details).toEqual({
        runId: run.id,
        baseContentHash: document.contentHash,
        currentContentHash: patched.contentHash
      })
      expect(ctx.services.live2dDocuments.get(document.id)).toEqual(patched)

      const staleDocument = ctx.services.live2dDocuments.get(seed.documentIds.layers)
      const staleRunId = insertAgentRun(ctx, {
        documentId: staleDocument.id,
        baseHash: staleDocument.contentHash,
        output: proposalOutput({ candidate: { layers: [] } })
      })
      const moved = ctx.services.live2dDocuments.patch(
        staleDocument.id,
        {
          state: {
            schema: 'live2d-layer-document/1',
            sourceKind: 'psd_import',
            width: 64,
            height: 64,
            bindingReadyPsdAssetId: 'psd_asset',
            items: ['body', 'face', 'eyes', 'mouth'].map((role) => ({
              id: `l_${role}`,
              name: role,
              role,
              bbox: [0, 0, 64, 64],
              visible: true,
              opacity: 1,
              blendMode: 'normal',
              previewAssetId: `preview_${role}`,
              locked: false
            })),
            validation: { passed: true, blockers: [], warnings: [] }
          }
        },
        staleDocument.rowVersion,
        IDS
      )
      const recordError = await rejectionOf(() =>
        ctx.services.live2dEditRuns.recordCandidate(
          candidateInput(ctx, {
            agentRunId: staleRunId,
            documentId: staleDocument.id,
            candidateState: { layers: [] },
            overrides: {
              baseRowVersion: staleDocument.rowVersion,
              baseContentHash: staleDocument.contentHash
            }
          })
        )
      )
      expect(recordError.code).toBe('LIVE2D_EDIT_RUN_STALE')
      expect(recordError.details).toEqual({
        runId: staleRunId,
        baseContentHash: staleDocument.contentHash,
        currentContentHash: moved.contentHash
      })
    } finally {
      await ctx.close()
    }
  })

  it('refuses cross-version candidates and unknown documents on the same version', async () => {
    const { ctx, seed } = await fixture()
    try {
      const secondVersion = ctx.services.live2dProjects.createVersion(
        seed.live2dProjectId,
        { sourceArtVersionId: seed.primaryArtVersionIds[0], allowDuplicateSource: false },
        seed.live2dProjectRowVersion,
        IDS
      )
      const secondDocuments = ctx.services.live2dProjects.listDocuments(secondVersion.id)
      const secondPreparation = secondDocuments.find((entry) => entry.kind === 'preparation')!
      const secondRun = await recordFor(ctx, seed, { documentId: secondPreparation.id })

      const firstPreparation = ctx.services.live2dDocuments.get(seed.documentIds.preparation)
      const versionError = thrownError(() =>
        ctx.services.live2dEditRuns.accept(
          firstPreparation.id,
          secondRun.run.id as string,
          firstPreparation.rowVersion,
          IDS
        )
      )
      expect(versionError.code).toBe('LIVE2D_VERSION_MISMATCH')
      expect(versionError.details).toEqual({
        expectedProjectVersionId: seed.live2dProjectVersionId,
        actualProjectVersionId: secondVersion.id
      })
      const rejectVersionError = thrownError(() =>
        ctx.services.live2dEditRuns.reject(firstPreparation.id, secondRun.run.id as string, IDS)
      )
      expect(rejectVersionError.code).toBe('LIVE2D_VERSION_MISMATCH')

      const layersRun = await recordFor(ctx, seed, { documentId: seed.documentIds.layers })
      const crossDocument = thrownError(() =>
        ctx.services.live2dEditRuns.accept(
          seed.documentIds.preparation,
          layersRun.run.id as string,
          firstPreparation.rowVersion,
          IDS
        )
      )
      expect(crossDocument.code).toBe('RESOURCE_NOT_FOUND')
      expect(crossDocument.details).toEqual({ resource: 'live2dEditRun' })

      expect(ctx.services.live2dProjects.listDocuments(secondVersion.id)).toEqual(secondDocuments)
      expect(ctx.services.live2dDocuments.get(secondPreparation.id)).toEqual(secondPreparation)
    } finally {
      await ctx.close()
    }
  })

  it('lets an accepted ai operation be undone through the shared history', async () => {
    const { ctx, seed } = await fixture()
    try {
      const initial = ctx.services.live2dDocuments.get(seed.documentIds.preparation)
      const { run, document, candidateState } = await recordFor(ctx, seed)
      const accepted = ctx.services.live2dEditRuns.accept(
        document.id,
        run.id as string,
        document.rowVersion,
        IDS
      )
      expect(accepted.state).toEqual(candidateState)

      const undone = ctx.services.live2dDocuments.undo(document.id, accepted.rowVersion, IDS)
      expect(undone).toMatchObject({
        state: initial.state,
        contentHash: initial.contentHash,
        rowVersion: 3
      })
      const operations = ctx.services.live2dDocuments.listOperations(document.id)
      expect(operations).toHaveLength(1)
      expect(operations[0]).toMatchObject({ source: 'ai', status: 'undone', resultRowVersion: 2 })
      expect(operations[0]?.undoneAt).toBe(ctx.clock.now())

      const redone = ctx.services.live2dDocuments.redo(document.id, undone.rowVersion, IDS)
      expect(redone.state).toEqual(candidateState)
      expect(ctx.services.live2dDocuments.listOperations(document.id)[0]).toMatchObject({
        source: 'ai',
        status: 'applied'
      })
    } finally {
      await ctx.close()
    }
  })

  it('requires the expected row version and a preview-ready run before accepting', async () => {
    const { ctx, seed } = await fixture()
    try {
      const { run, document } = await recordFor(ctx, seed)
      const staleVersion = thrownError(() =>
        ctx.services.live2dEditRuns.accept(document.id, run.id as string, document.rowVersion + 1, IDS)
      )
      expect(staleVersion.code).toBe('ROW_VERSION_CONFLICT')
      expect(staleVersion.details).toEqual({ expected: 2, actual: 1 })

      const accepted = ctx.services.live2dEditRuns.accept(
        document.id,
        run.id as string,
        document.rowVersion,
        IDS
      )
      expect(accepted.rowVersion).toBe(2)
      const acceptedAgain = thrownError(() =>
        ctx.services.live2dEditRuns.accept(document.id, run.id as string, accepted.rowVersion, IDS)
      )
      expect(acceptedAgain.code).toBe('LIVE2D_EDIT_RUN_NOT_READY')
      expect(acceptedAgain.details).toEqual({ runId: run.id, status: 'accepted' })

      const unknownRun = newId('live2dEditRun')
      for (const [method, targetRunId] of [
        ['accept', unknownRun],
        ['accept', 'l2drun_invalid'],
        ['reject', unknownRun],
        ['reject', 'l2drun_invalid']
      ] as const) {
        const error = thrownError(() =>
          method === 'accept'
            ? ctx.services.live2dEditRuns.accept(document.id, targetRunId, accepted.rowVersion, IDS)
            : ctx.services.live2dEditRuns.reject(document.id, targetRunId, IDS)
        )
        expect(error.code).toBe('RESOURCE_NOT_FOUND')
        expect(error.details).toEqual({ resource: 'live2dEditRun' })
      }

      for (const documentId of [newId('live2dDocument'), 'l2ddoc_invalid']) {
        const error = thrownError(() => ctx.services.live2dEditRuns.reject(documentId, run.id as string, IDS))
        expect(error.code).toBe('RESOURCE_NOT_FOUND')
        expect(error.details).toEqual({ resource: 'live2dDocument' })
      }
    } finally {
      await ctx.close()
    }
  })

  it('validates candidate preview assets against the asset store', async () => {
    const { ctx, seed } = await fixture()
    try {
      const document = ctx.services.live2dDocuments.get(seed.documentIds.preparation)
      // 候选之前的资产只作审计留痕：文档引用已被清理的历史资产时，新候选仍必须能记录。
      const staleAssetRun = insertAgentRun(ctx, {
        documentId: document.id,
        baseHash: document.contentHash,
        output: proposalOutput({ candidate: {} })
      })
      const staleBeforeAssetId = newId('asset')
      const recorded = await ctx.services.live2dEditRuns.recordCandidate(
        candidateInput(ctx, {
          agentRunId: staleAssetRun,
          documentId: document.id,
          candidateState: {},
          proposalPayload: { candidate: {} },
          beforeAssetIds: [staleBeforeAssetId]
        })
      )
      expect(recorded).toMatchObject({ status: 'preview_ready', beforeAssetIds: [staleBeforeAssetId] })

      const missingAfterRun = insertAgentRun(ctx, {
        documentId: document.id,
        baseHash: document.contentHash,
        output: proposalOutput({ candidate: {} })
      })
      const missingAfter = await rejectionOf(() =>
        ctx.services.live2dEditRuns.recordCandidate(
          candidateInput(ctx, {
            agentRunId: missingAfterRun,
            documentId: document.id,
            afterAssetIds: [newId('asset')]
          })
        )
      )
      expect(missingAfter.code).toBe('RESOURCE_NOT_FOUND')
      expect(missingAfter.details).toEqual({ resource: 'asset' })

      const malformedAssetRun = insertAgentRun(ctx, {
        documentId: document.id,
        baseHash: document.contentHash,
        output: proposalOutput({ candidate: {} })
      })
      const malformedAsset = await rejectionOf(() =>
        ctx.services.live2dEditRuns.recordCandidate(
          candidateInput(ctx, {
            agentRunId: malformedAssetRun,
            documentId: document.id,
            afterAssetIds: ['ast_invalid']
          })
        )
      )
      expect(malformedAsset.code).toBe('RESOURCE_NOT_FOUND')
      expect(malformedAsset.details).toEqual({ resource: 'asset' })

      const badCandidateRun = insertAgentRun(ctx, {
        documentId: document.id,
        baseHash: document.contentHash,
        output: proposalOutput({ candidate: {} })
      })
      const badCandidate = await rejectionOf(() =>
        ctx.services.live2dEditRuns.recordCandidate(
          candidateInput(ctx, {
            agentRunId: badCandidateRun,
            documentId: document.id,
            overrides: { candidateState: [] as unknown as Record<string, unknown> }
          })
        )
      )
      expect(badCandidate.code).toBe('REQUEST_INVALID')
      expect(badCandidate.details).toEqual({ reason: 'candidate state must be a plain object' })
    } finally {
      await ctx.close()
    }
  })
})

describe('live2d edit run routes', () => {
  it('serves accept and reject with If-Match, ETag and RFC 3339 timestamps', async () => {
    const { ctx, seed } = await fixture()
    try {
      const first = await recordFor(ctx, seed, {
        documentId: seed.documentIds.preparation,
        candidateState: { value: 1 }
      })
      const second = await recordFor(ctx, seed, {
        documentId: seed.documentIds.layers,
        candidateState: { layers: [] }
      })
      const acceptUrl = `/api/v1/live2d-documents/${first.document.id}/edit-runs/${first.run.id}/accept`

      const missingMatch = await ctx.app.inject({ method: 'POST', url: acceptUrl, headers: ctx.auth })
      expect(missingMatch.statusCode).toBe(428)
      expect(missingMatch.json<ProblemJson>().error.code).toBe('PRECONDITION_REQUIRED')

      const stale = await ctx.app.inject({
        method: 'POST',
        url: acceptUrl,
        headers: { ...ctx.auth, 'if-match': '"9"' }
      })
      expect(stale.statusCode).toBe(409)
      expect(stale.json<ProblemJson>().error).toMatchObject({
        code: 'ROW_VERSION_CONFLICT',
        details: { expected: 9, actual: 1 }
      })

      const accepted = await ctx.app.inject({
        method: 'POST',
        url: acceptUrl,
        headers: { ...ctx.auth, 'if-match': '"1"' }
      })
      expect(accepted.statusCode).toBe(200)
      expect(accepted.headers.etag).toBe('"2"')
      const acceptedBody = accepted.json<{
        id: string
        state: Record<string, unknown>
        rowVersion: number
        updatedAt: string
      }>()
      expect(acceptedBody).toMatchObject({ id: first.document.id, state: { value: 1 }, rowVersion: 2 })
      expect(Number.isNaN(Date.parse(acceptedBody.updatedAt))).toBe(false)

      const acceptedAgain = await ctx.app.inject({
        method: 'POST',
        url: acceptUrl,
        headers: { ...ctx.auth, 'if-match': '"2"' }
      })
      expect(acceptedAgain.statusCode).toBe(409)
      expect(acceptedAgain.json<ProblemJson>().error).toMatchObject({
        code: 'LIVE2D_EDIT_RUN_NOT_READY',
        details: { runId: first.run.id, status: 'accepted' }
      })

      const layersBefore = ctx.services.live2dDocuments.get(seed.documentIds.layers)
      const rejectUrl = `/api/v1/live2d-documents/${second.document.id}/edit-runs/${second.run.id}/reject`
      const rejected = await ctx.app.inject({ method: 'POST', url: rejectUrl, headers: ctx.auth })
      expect(rejected.statusCode).toBe(200)
      const rejectedBody = rejected.json<{
        id: string
        status: string
        candidateState: Record<string, unknown> | null
        createdAt: string
        finishedAt: string | null
      }>()
      expect(rejectedBody).toMatchObject({
        id: second.run.id,
        status: 'rejected',
        candidateState: { layers: [] }
      })
      expect(Number.isNaN(Date.parse(rejectedBody.createdAt))).toBe(false)
      expect(Number.isNaN(Date.parse(rejectedBody.finishedAt!))).toBe(false)
      expect(ctx.services.live2dDocuments.get(seed.documentIds.layers)).toEqual(layersBefore)

      const unknownRun = await ctx.app.inject({
        method: 'POST',
        url: `/api/v1/live2d-documents/${first.document.id}/edit-runs/${newId('live2dEditRun')}/accept`,
        headers: { ...ctx.auth, 'if-match': '"2"' }
      })
      expect(unknownRun.statusCode).toBe(404)
      expect(unknownRun.json<ProblemJson>().error).toMatchObject({
        code: 'RESOURCE_NOT_FOUND',
        details: { resource: 'live2dEditRun' }
      })
    } finally {
      await ctx.close()
    }
  })
})

describe('live2d layer state result candidates', () => {
  function newLayerResult(id: string, kind: 'add_layer_state' | 'add_layer') {
    return {
      id,
      kind,
      label: id,
      status: 'ready' as const,
      ...(kind === 'add_layer_state' ? { hideLayerIds: ['l_eyes'] } : {}),
      newLayers: [
        {
          role: 'eyes' as const,
          name: id,
          bbox: [0, 0, 64, 64] as [number, number, number, number],
          pixelAssetId: `ast_${id}_pixel`,
          previewAssetId: `ast_${id}_preview`,
          ...(kind === 'add_layer' ? { afterLayerId: 'l_face' } : {})
        }
      ],
      evidence: { summary: id }
    }
  }

  function stateOperations(id: string, kind: 'add_layer_state' | 'add_layer'): LayerOperation[] {
    const layerId = `layer_${id}`
    const add: LayerOperation = {
      type: 'add_layer',
      layer: {
        id: layerId,
        name: id,
        role: 'eyes',
        bbox: [0, 0, 64, 64],
        visible: kind === 'add_layer',
        opacity: 1,
        blendMode: 'normal',
        previewAssetId: `ast_${id}_preview`,
        pixelAssetId: `ast_${id}_pixel`,
        locked: false,
        source: { kind: kind === 'add_layer_state' ? 'layer_state' : 'missing_layer' }
      },
      ...(kind === 'add_layer' ? { afterLayerId: 'l_face' } : {})
    }
    if (kind === 'add_layer') return [add]
    return [
      add,
      {
        type: 'add_layer_state',
        state: {
          id,
          label: id,
          showLayerIds: [layerId],
          hideLayerIds: ['l_eyes'],
          source: 'auto'
        }
      }
    ]
  }

  it('splits one run into independent candidates and accepts each without staling the other', async () => {
    const { ctx, seed } = await fixture()
    try {
      const layersInitial = ctx.services.live2dDocuments.get(seed.documentIds.layers)
      const layerState = validLayerDocumentState({
        previewSpace: 'layer',
        items: ['body', 'face', 'eyes', 'mouth'].map((role) => ({
          id: `l_${role}`,
          name: role,
          role,
          bbox: [0, 0, 64, 64],
          visible: true,
          opacity: 1,
          blendMode: 'normal',
          previewAssetId: `preview_${role}`,
          locked: false
        }))
      })
      const layersDoc = ctx.services.live2dDocuments.patch(
        layersInitial.id,
        { state: layerState },
        layersInitial.rowVersion,
        IDS
      )
      const previewAssetId = await ingestImage(ctx, { r: 10, g: 20, b: 30 })
      const eyesClosed = newLayerResult('eyes.closed', 'add_layer_state')
      const mouthOpen = newLayerResult('mouth.open', 'add_layer_state')
      const missingHair = newLayerResult('hair.back', 'add_layer')
      const failedResult = {
        id: 'smile',
        kind: 'add_layer_state' as const,
        label: '微笑',
        status: 'failed' as const,
        failureReason: '参考图不足',
        evidence: { summary: '缺少参考图' }
      }
      const payload = {
        schemaVersion: LIVE2D_LAYER_STATE_PROPOSAL_SCHEMA,
        results: [eyesClosed, mouthOpen, missingHair, failedResult]
      }
      const runId = insertAgentRun(ctx, {
        documentId: layersDoc.id,
        baseHash: layersDoc.contentHash,
        definitionId: LIVE2D_LAYERS_STATE_ID,
        definitionVersion: LIVE2D_LAYERS_AGENT_DEFINITION_VERSION,
        output: proposalOutput(payload, LIVE2D_LAYER_STATE_PROPOSAL_SCHEMA)
      })
      const base = {
        agentRunId: runId,
        documentId: layersDoc.id,
        definitionId: LIVE2D_LAYERS_STATE_ID,
        definitionVersion: LIVE2D_LAYERS_AGENT_DEFINITION_VERSION,
        baseRowVersion: layersDoc.rowVersion,
        baseContentHash: layersDoc.contentHash,
        intent: '自动补层',
        operationSource: 'ai' as const,
        proposalSchema: LIVE2D_LAYER_STATE_PROPOSAL_SCHEMA,
        context: { source: 'auto', resultId: 'eyes.closed' },
        beforeAssetIds: [previewAssetId],
        afterAssetIds: []
      }
      const first = await ctx.services.live2dEditRuns.recordResultCandidate({
        ...base,
        resultId: 'eyes.closed',
        proposalHash: hashCanonical(eyesClosed),
        candidateOperations: stateOperations('eyes.closed', 'add_layer_state'),
        evidence: { label: '闭眼' }
      })
      const second = await ctx.services.live2dEditRuns.recordResultCandidate({
        ...base,
        resultId: 'mouth.open',
        context: { source: 'auto', resultId: 'mouth.open' },
        proposalHash: hashCanonical(mouthOpen),
        candidateOperations: stateOperations('mouth.open', 'add_layer_state'),
        evidence: { label: '张嘴' }
      })
      const third = await ctx.services.live2dEditRuns.recordResultCandidate({
        ...base,
        resultId: 'hair.back',
        context: { source: 'auto', resultId: 'hair.back' },
        proposalHash: hashCanonical(missingHair),
        candidateOperations: stateOperations('hair.back', 'add_layer'),
        evidence: { label: '后发' }
      })
      const failed = await ctx.services.live2dEditRuns.recordFailedResult({
        agentRunId: runId,
        resultId: 'smile',
        documentId: layersDoc.id,
        definitionId: LIVE2D_LAYERS_STATE_ID,
        definitionVersion: LIVE2D_LAYERS_AGENT_DEFINITION_VERSION,
        baseRowVersion: layersDoc.rowVersion,
        baseContentHash: layersDoc.contentHash,
        intent: '自动补层',
        operationSource: 'ai',
        proposalSchema: LIVE2D_LAYER_STATE_PROPOSAL_SCHEMA,
        proposalHash: hashCanonical(failedResult),
        context: { source: 'auto', resultId: 'smile' },
        evidence: { label: '微笑', failureReason: '参考图不足' }
      })
      expect(first).toMatchObject({
        resultId: 'eyes.closed',
        status: 'preview_ready',
        candidateState: null
      })
      expect(first.candidateOperations).toEqual(stateOperations('eyes.closed', 'add_layer_state'))
      expect(second.resultId).toBe('mouth.open')
      expect(third.resultId).toBe('hair.back')
      expect(failed).toMatchObject({ resultId: 'smile', status: 'failed', candidateOperations: null })

      const listed = ctx.services.live2dEditRuns.listForDocument(layersDoc.id)
      expect(listed).toHaveLength(4)
      expect(listed.map((run) => [run.resultId, run.status])).toEqual(
        expect.arrayContaining([
          ['smile', 'failed'],
          ['hair.back', 'preview_ready'],
          ['mouth.open', 'preview_ready'],
          ['eyes.closed', 'preview_ready']
        ])
      )

      const acceptedEyes = ctx.services.live2dEditRuns.accept(
        layersDoc.id,
        first.id,
        layersDoc.rowVersion,
        IDS
      )
      expect(acceptedEyes.state.layerStates).toEqual([
        expect.objectContaining({
          id: 'eyes.closed',
          label: 'eyes.closed',
          showLayerIds: ['layer_eyes.closed'],
          hideLayerIds: ['l_eyes'],
          source: 'auto',
          editRunId: first.id
        })
      ])
      const listedAfterFirst = ctx.services.live2dEditRuns.listForDocument(layersDoc.id)
      expect(listedAfterFirst.find((run) => run.resultId === 'mouth.open')?.status).toBe('preview_ready')
      expect(listedAfterFirst.find((run) => run.resultId === 'hair.back')?.status).toBe('preview_ready')

      const acceptedMouth = ctx.services.live2dEditRuns.accept(
        layersDoc.id,
        second.id,
        acceptedEyes.rowVersion,
        IDS
      )
      const acceptedMouthState = live2dLayerDocumentStateSchema.parse(acceptedMouth.state)
      expect(acceptedMouthState.layerStates?.map((entry) => entry.id)).toEqual(['eyes.closed', 'mouth.open'])
      expect(acceptedMouthState.items).toHaveLength(6)
      expect(operationCount(ctx, layersDoc.id)).toBe(3)
    } finally {
      await ctx.close()
    }
  })
})
