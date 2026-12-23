import { describe, expect, it } from 'vitest'
import { hashCanonical, newId } from '@agent2live/contracts'
import {
  LIVE2D_LAYERS_AGENT_DEFINITION_VERSION,
  LIVE2D_LAYERS_DECOMPOSE_ID,
  LIVE2D_LAYERS_DECOMPOSE_PROPOSAL_SCHEMA
} from '../../../src/domains/live2d/layers/agent-definitions'
import { preparationLayerArtAssetId } from '../../../src/domains/live2d/preparation/layer-art'
import {
  applyLayerArtKeyConversion,
  preflightLayerArtKeyConversion
} from '../../../src/domains/live2d/preparation/layer-art-conversion'
import { hashLive2DDocumentState } from '../../../src/domains/live2d/state'
import type { RequestIds } from '../../../src/platform/services/request-ids'
import { createTestApp, type TestApp } from '../../helpers/app'
import { png } from '../../helpers/files'
import { seedLive2DM0, type Live2DM0Seed } from '../../helpers/seed-live2d-m0'

const IDS: RequestIds = { requestId: 'layer-art-conversion', traceId: 'layer-art-conversion' }

const BOARD_PROMPT_SCHEMA = 'live2d-board-prompt/1'

interface Fixture {
  ctx: TestApp
  seed: Live2DM0Seed
}

async function fixture(): Promise<Fixture> {
  const ctx = await createTestApp()
  const seed = await seedLive2DM0(ctx)
  return { ctx, seed }
}

async function uploadImage(ctx: TestApp, color: { r: number; g: number; b: number }): Promise<string> {
  const uploaded = await ctx.services.assets.ingestUpload({
    bytes: await png(64, 96, color),
    declaredMime: 'image/png',
    originalName: 'art.png',
    requestId: IDS.requestId,
    traceId: IDS.traceId
  })
  return uploaded.asset.id
}

interface InsertRunInput {
  documentId: string
  definitionId: string
  definitionVersion: string
  context: Record<string, unknown>
  baseHashes: Record<string, string>
  status?: string
  output?: unknown
}

function insertAgentRun(ctx: TestApp, input: InsertRunInput): string {
  const runId = newId('agentRun')
  const sessionId = newId('agentSession')
  const now = ctx.clock.now()
  ctx.db.prepare('insert into agent_sessions (id, created_at) values (?, ?)').run(sessionId, now)
  const inputHash = hashCanonical({
    definitionId: input.definitionId,
    definitionVersion: input.definitionVersion,
    scope: { kind: 'live2dDocument', id: input.documentId },
    context: input.context
  })
  ctx.db
    .prepare(
      `insert into agent_runs
       (id, session_id, parent_run_id, definition_id, definition_version, scope_kind, scope_id,
        status, input_hash, context_json, provider_connection_id, provider_model_id, idempotency_key,
        output_json, error_code, created_at, finished_at)
       values (?, ?, null, ?, ?, 'live2dDocument', ?, ?, ?, ?, null, null, ?, ?, null, ?, ?)`
    )
    .run(
      runId,
      sessionId,
      input.definitionId,
      input.definitionVersion,
      input.documentId,
      input.status ?? 'completed',
      inputHash,
      JSON.stringify({ input: input.context, baseHashes: input.baseHashes, snapshotRef: null }),
      `idem-${runId}`,
      input.output === undefined ? null : JSON.stringify(input.output),
      now,
      now
    )
  return runId
}

interface PreparationCandidateInput {
  documentId: string
  projectVersionId: string
  baseContentHash: string
  candidateState: Record<string, unknown>
}

async function recordPreparationCandidate(ctx: TestApp, input: PreparationCandidateInput): Promise<string> {
  const payload = { schemaVersion: BOARD_PROMPT_SCHEMA, prompt: '角色板提示词' }
  const runId = insertAgentRun(ctx, {
    documentId: input.documentId,
    definitionId: 'live2d.preparation.board_prompt',
    definitionVersion: '1.0.0',
    context: {
      projectVersionId: input.projectVersionId,
      documentId: input.documentId,
      documentKind: 'preparation'
    },
    baseHashes: { live2dDocument: input.baseContentHash },
    output: {
      kind: 'proposal',
      proposalSchema: BOARD_PROMPT_SCHEMA,
      proposalHash: hashCanonical(payload),
      payload
    }
  })
  await ctx.services.live2dEditRuns.recordCandidate({
    agentRunId: runId,
    documentId: input.documentId,
    definitionId: 'live2d.preparation.board_prompt',
    definitionVersion: '1.0.0',
    baseRowVersion: ctx.services.live2dDocuments.get(input.documentId).rowVersion,
    baseContentHash: input.baseContentHash,
    intent: '角色板提示词',
    operationSource: 'ai',
    proposalSchema: BOARD_PROMPT_SCHEMA,
    proposalHash: hashCanonical(payload),
    context: {},
    candidateState: input.candidateState,
    beforeAssetIds: [],
    afterAssetIds: [],
    evidence: {},
    ids: IDS
  })
  return runId
}

function decomposeContext(seed: Live2DM0Seed, legacyAssetId: string): Record<string, unknown> {
  return {
    projectVersionId: seed.live2dProjectVersionId,
    documentId: seed.documentIds.layers,
    documentKind: 'layers',
    preparationDocumentId: seed.documentIds.preparation,
    layerReadyArtAssetId: legacyAssetId,
    providerMode: 'private_worker',
    consentHash: 'c'.repeat(64)
  }
}

function insertDecomposeRun(ctx: TestApp, seed: Live2DM0Seed, legacyAssetId: string): string {
  const layers = ctx.services.live2dDocuments.get(seed.documentIds.layers)
  return insertAgentRun(ctx, {
    documentId: seed.documentIds.layers,
    definitionId: LIVE2D_LAYERS_DECOMPOSE_ID,
    definitionVersion: LIVE2D_LAYERS_AGENT_DEFINITION_VERSION,
    context: decomposeContext(seed, legacyAssetId),
    baseHashes: { live2dDocument: layers.contentHash }
  })
}

async function recordDecomposeCandidate(
  ctx: TestApp,
  seed: Live2DM0Seed,
  legacyAssetId: string
): Promise<string> {
  const layers = ctx.services.live2dDocuments.get(seed.documentIds.layers)
  const payload = { candidate: {} }
  const runId = insertAgentRun(ctx, {
    documentId: layers.id,
    definitionId: LIVE2D_LAYERS_DECOMPOSE_ID,
    definitionVersion: LIVE2D_LAYERS_AGENT_DEFINITION_VERSION,
    context: decomposeContext(seed, legacyAssetId),
    baseHashes: { live2dDocument: layers.contentHash },
    output: {
      kind: 'proposal',
      proposalSchema: LIVE2D_LAYERS_DECOMPOSE_PROPOSAL_SCHEMA,
      proposalHash: hashCanonical(payload),
      payload
    }
  })
  await ctx.services.live2dEditRuns.recordCandidate({
    agentRunId: runId,
    documentId: layers.id,
    definitionId: LIVE2D_LAYERS_DECOMPOSE_ID,
    definitionVersion: LIVE2D_LAYERS_AGENT_DEFINITION_VERSION,
    baseRowVersion: layers.rowVersion,
    baseContentHash: layers.contentHash,
    intent: 'See-through 分解',
    operationSource: 'ai',
    proposalSchema: LIVE2D_LAYERS_DECOMPOSE_PROPOSAL_SCHEMA,
    proposalHash: hashCanonical(payload),
    context: {
      layerReadyArtAssetId: legacyAssetId,
      providerMode: 'private_worker',
      consentHash: 'd'.repeat(64)
    },
    candidateState: {},
    beforeAssetIds: [],
    afterAssetIds: [],
    evidence: {},
    ids: IDS
  })
  return runId
}

function insertPreparationRun(ctx: TestApp, seed: Live2DM0Seed, baseContentHash: string): string {
  return insertAgentRun(ctx, {
    documentId: seed.documentIds.preparation,
    definitionId: 'live2d.preparation.board_prompt',
    definitionVersion: '1.0.0',
    context: {
      projectVersionId: seed.live2dProjectVersionId,
      documentId: seed.documentIds.preparation,
      documentKind: 'preparation'
    },
    baseHashes: { live2dDocument: baseContentHash }
  })
}

interface ConflictFixture extends Fixture {
  documentId: string
  boardAssetId: string
  legacyAssetId: string
  candidateId: string
  decomposeRunId: string
  preparationRunId: string
  oldDocumentHash: string
}

/** 准备文档同时保留新旧两个主图键，并带有撤销记录、候选与冻结运行上下文。 */
async function conflictFixture(): Promise<ConflictFixture> {
  const { ctx, seed } = await fixture()
  const boardAssetId = await uploadImage(ctx, { r: 20, g: 40, b: 80 })
  const legacyAssetId = await uploadImage(ctx, { r: 200, g: 180, b: 160 })
  const documentId = seed.documentIds.preparation
  const docs = ctx.services.live2dDocuments
  let document = docs.patch(documentId, { state: { layerReadyArtAssetId: legacyAssetId } }, 1, IDS)
  document = docs.patch(
    documentId,
    { state: { boardArtAssetId: boardAssetId, layerReadyArtAssetId: legacyAssetId } },
    document.rowVersion,
    IDS
  )
  const candidateId = await recordPreparationCandidate(ctx, {
    documentId,
    projectVersionId: seed.live2dProjectVersionId,
    baseContentHash: document.contentHash,
    candidateState: { boardArtAssetId: boardAssetId, layerReadyArtAssetId: legacyAssetId }
  })
  const decomposeRunId = insertDecomposeRun(ctx, seed, legacyAssetId)
  await recordDecomposeCandidate(ctx, seed, legacyAssetId)
  const preparationRunId = insertPreparationRun(ctx, seed, document.contentHash)
  return {
    ctx,
    seed,
    documentId,
    boardAssetId,
    legacyAssetId,
    candidateId,
    decomposeRunId,
    preparationRunId,
    oldDocumentHash: document.contentHash
  }
}

function dumpRows(db: TestApp['db']): string {
  const documents = db.prepare('select id, state_json, content_hash from live2d_documents order by id').all()
  const operations = db
    .prepare(
      `select id, before_state_json, after_state_json, before_hash, after_hash
       from live2d_edit_operations order by id`
    )
    .all()
  const editRuns = db
    .prepare(
      'select id, base_content_hash, context_json, candidate_state_json from live2d_edit_runs order by id'
    )
    .all()
  const runs = db.prepare('select id, context_json, input_hash from agent_runs order by id').all()
  return JSON.stringify({ documents, operations, editRuns, runs })
}

function operationStates(db: TestApp['db'], documentId: string) {
  return db
    .prepare(
      `select sequence, before_state_json, after_state_json, before_hash, after_hash
       from live2d_edit_operations where document_id = ? order by sequence`
    )
    .all(documentId) as Array<{
    sequence: number
    before_state_json: string
    after_state_json: string
    before_hash: string
    after_hash: string
  }>
}

function runContextRow(db: TestApp['db'], runId: string) {
  return db.prepare('select context_json, input_hash from agent_runs where id = ?').get(runId) as {
    context_json: string
    input_hash: string
  }
}

describe('legacy layer art key conversion', () => {
  it('preflights the conflict without writing and converts the document chain', async () => {
    const f = await conflictFixture()
    try {
      const before = dumpRows(f.ctx.db)
      const preflight = preflightLayerArtKeyConversion(f.ctx.db)
      expect(preflight).toMatchObject({
        mode: 'preflight',
        documents: 1,
        operations: 2,
        candidateStates: 1,
        editRunContexts: 1,
        runContexts: 2,
        baseHashes: 3,
        skipped: []
      })
      expect(preflight.conflicts).toEqual([
        {
          documentId: f.documentId,
          keptAssetId: f.boardAssetId,
          boardAssetId: f.boardAssetId,
          legacyAssetId: f.legacyAssetId
        }
      ])
      expect(dumpRows(f.ctx.db)).toBe(before)

      const applied = applyLayerArtKeyConversion(f.ctx.db)
      expect(applied).toEqual({ ...preflight, mode: 'apply' })
      const document = f.ctx.services.live2dDocuments.get(f.documentId)
      expect(document.state).toEqual({ boardArtAssetId: f.boardAssetId })
      expect(document.contentHash).toBe(hashLive2DDocumentState(document.state))
      expect(document.contentHash).not.toBe(f.oldDocumentHash)

      const operations = operationStates(f.ctx.db, f.documentId)
      expect(operations.map((op) => JSON.parse(op.after_state_json))).toEqual([
        { boardArtAssetId: f.legacyAssetId },
        { boardArtAssetId: f.boardAssetId }
      ])
      for (const op of operations) {
        expect(op.before_hash).toBe(hashLive2DDocumentState(JSON.parse(op.before_state_json)))
        expect(op.after_hash).toBe(hashLive2DDocumentState(JSON.parse(op.after_state_json)))
      }
      expect(operations[0]?.after_hash).toBe(operations[1]?.before_hash)
      expect(operations[1]?.after_hash).toBe(document.contentHash)
    } finally {
      await f.ctx.close()
    }
  })

  it('rewrites decompose candidate context keys to the board art key', async () => {
    const f = await conflictFixture()
    try {
      applyLayerArtKeyConversion(f.ctx.db)
      const rows = f.ctx.db
        .prepare('select context_json from live2d_edit_runs where document_id = ?')
        .all(f.seed.documentIds.layers) as Array<{ context_json: string }>
      expect(rows).toHaveLength(1)
      const context = JSON.parse(rows[0]!.context_json) as Record<string, unknown>
      expect(context).toMatchObject({
        boardArtAssetId: f.legacyAssetId,
        consentHash: 'd'.repeat(64)
      })
      expect(context).not.toHaveProperty('layerReadyArtAssetId')
    } finally {
      await f.ctx.close()
    }
  })
})

describe('legacy layer art key hash mapping', () => {
  it('keeps candidates and frozen run contexts readable with mapped base hashes', async () => {
    const f = await conflictFixture()
    try {
      applyLayerArtKeyConversion(f.ctx.db)
      const candidates = f.ctx.services.live2dEditRuns.listForDocument(f.documentId)
      expect(candidates).toHaveLength(1)
      expect(candidates[0]).toMatchObject({
        agentRunId: f.candidateId,
        status: 'preview_ready',
        baseContentHash: f.ctx.services.live2dDocuments.get(f.documentId).contentHash,
        candidateState: { boardArtAssetId: f.boardAssetId }
      })
      expect(candidates[0]?.candidateState).not.toHaveProperty('layerReadyArtAssetId')

      const decompose = JSON.parse(runContextRow(f.ctx.db, f.decomposeRunId).context_json) as {
        input: Record<string, unknown>
      }
      expect(decompose.input).toMatchObject({
        boardArtAssetId: f.legacyAssetId,
        consentHash: 'c'.repeat(64)
      })
      expect(decompose.input).not.toHaveProperty('layerReadyArtAssetId')
      const decomposeHash = runContextRow(f.ctx.db, f.decomposeRunId).input_hash
      expect(decomposeHash).toBe(
        hashCanonical({
          definitionId: LIVE2D_LAYERS_DECOMPOSE_ID,
          definitionVersion: LIVE2D_LAYERS_AGENT_DEFINITION_VERSION,
          scope: { kind: 'live2dDocument', id: f.seed.documentIds.layers },
          context: decompose.input
        })
      )

      const preparation = JSON.parse(runContextRow(f.ctx.db, f.preparationRunId).context_json) as {
        baseHashes: Record<string, string>
      }
      expect(preparation.baseHashes.live2dDocument).toBe(
        f.ctx.services.live2dDocuments.get(f.documentId).contentHash
      )
    } finally {
      await f.ctx.close()
    }
  })

  it('is idempotent: a second run changes nothing and reports zero work', async () => {
    const f = await conflictFixture()
    try {
      applyLayerArtKeyConversion(f.ctx.db)
      const converted = dumpRows(f.ctx.db)
      const second = applyLayerArtKeyConversion(f.ctx.db)
      expect(second).toMatchObject({
        mode: 'apply',
        documents: 0,
        operations: 0,
        candidateStates: 0,
        editRunContexts: 0,
        runContexts: 0,
        baseHashes: 0,
        conflicts: [],
        skipped: []
      })
      expect(dumpRows(f.ctx.db)).toBe(converted)
    } finally {
      await f.ctx.close()
    }
  })
})

describe('legacy layer art key document migration', () => {
  it('moves a legacy-only main art onto the board key', async () => {
    const { ctx, seed } = await fixture()
    try {
      const legacyAssetId = await uploadImage(ctx, { r: 120, g: 100, b: 80 })
      const documents = ctx.services.live2dDocuments
      documents.patch(
        seed.documentIds.preparation,
        { state: { layerReadyArtAssetId: legacyAssetId } },
        1,
        IDS
      )
      const report = applyLayerArtKeyConversion(ctx.db)
      expect(report.documents).toBe(1)
      const converted = documents.get(seed.documentIds.preparation)
      expect(converted.state).toEqual({ boardArtAssetId: legacyAssetId })
      expect(converted.contentHash).toBe(hashLive2DDocumentState(converted.state))
    } finally {
      await ctx.close()
    }
  })

  it('removes an empty legacy key while keeping the board key empty', async () => {
    const { ctx, seed } = await fixture()
    try {
      const documents = ctx.services.live2dDocuments
      documents.patch(
        seed.documentIds.preparation,
        { state: { boardArtAssetId: '', layerReadyArtAssetId: '' } },
        1,
        IDS
      )
      const report = applyLayerArtKeyConversion(ctx.db)
      expect(report.documents).toBe(1)
      const converted = documents.get(seed.documentIds.preparation)
      expect(converted.state).toEqual({ boardArtAssetId: '' })
      expect(preparationLayerArtAssetId(converted.state)).toBeNull()
    } finally {
      await ctx.close()
    }
  })

  it('waits for pending runs on a preparation document before converting it', async () => {
    const { ctx, seed } = await fixture()
    try {
      const legacyAssetId = await uploadImage(ctx, { r: 60, g: 20, b: 40 })
      ctx.services.live2dDocuments.patch(
        seed.documentIds.preparation,
        { state: { layerReadyArtAssetId: legacyAssetId } },
        1,
        IDS
      )
      const pendingRunId = insertPreparationRun(ctx, seed, 'a'.repeat(64))
      ctx.db.prepare("update agent_runs set status = 'queued' where id = ?").run(pendingRunId)
      const blocked = applyLayerArtKeyConversion(ctx.db)
      expect(blocked.documents).toBe(0)
      expect(blocked.skipped).toEqual([
        { kind: 'document', id: seed.documentIds.preparation, reason: 'pending_run' }
      ])

      ctx.db.prepare("update agent_runs set status = 'completed' where id = ?").run(pendingRunId)
      applyLayerArtKeyConversion(ctx.db)
      const converted = ctx.services.live2dDocuments.get(seed.documentIds.preparation)
      expect(preparationLayerArtAssetId(converted.state)).toBe(legacyAssetId)
    } finally {
      await ctx.close()
    }
  })
})

describe('legacy layer art key asset guards', () => {
  it('falls back to the legacy asset when the board asset cannot be resolved and reports the conflict', async () => {
    const { ctx, seed } = await fixture()
    try {
      const legacyAssetId = await uploadImage(ctx, { r: 30, g: 70, b: 110 })
      const documents = ctx.services.live2dDocuments
      const patched = documents.patch(
        seed.documentIds.preparation,
        { state: { boardArtAssetId: 'ast_missing', layerReadyArtAssetId: legacyAssetId } },
        1,
        IDS
      )
      const report = preflightLayerArtKeyConversion(ctx.db)
      expect(report.documents).toBe(1)
      expect(report.conflicts).toEqual([
        {
          documentId: seed.documentIds.preparation,
          keptAssetId: legacyAssetId,
          boardAssetId: 'ast_missing',
          legacyAssetId
        }
      ])
      applyLayerArtKeyConversion(ctx.db)
      const converted = documents.get(seed.documentIds.preparation)
      expect(converted.state).toEqual({ boardArtAssetId: legacyAssetId })
      expect(converted.contentHash).not.toBe(patched.contentHash)
      expect(converted.contentHash).toBe(hashLive2DDocumentState(converted.state))
    } finally {
      await ctx.close()
    }
  })

  it('leaves a legacy document untouched when its asset cannot be found', async () => {
    const { ctx, seed } = await fixture()
    try {
      const documents = ctx.services.live2dDocuments
      const patched = documents.patch(
        seed.documentIds.preparation,
        { state: { layerReadyArtAssetId: 'ast_missing' } },
        1,
        IDS
      )
      const report = applyLayerArtKeyConversion(ctx.db)
      expect(report.documents).toBe(0)
      expect(report.skipped).toEqual([
        { kind: 'document', id: seed.documentIds.preparation, reason: 'asset_not_found' }
      ])
      const untouched = documents.get(seed.documentIds.preparation)
      expect(untouched.state).toEqual({ layerReadyArtAssetId: 'ast_missing' })
      expect(untouched.contentHash).toBe(patched.contentHash)
    } finally {
      await ctx.close()
    }
  })
})
