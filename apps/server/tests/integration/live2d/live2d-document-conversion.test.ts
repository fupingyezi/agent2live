import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import sharp from 'sharp'
import { describe, expect, it } from 'vitest'
import {
  createLive2DRigDocumentState,
  hashCanonical,
  live2dLayerDocumentStateSchema,
  newId,
  sha256Hex
} from '@agent2live/contracts'
import { hashLive2DDocumentState } from '../../../src/domains/live2d/state'
import {
  applyLive2DDocumentConversion,
  preflightLive2DDocumentConversion
} from '../../../src/domains/live2d/document-conversion'
import { createTestApp, type TestApp } from '../../helpers/app'
import { seedLive2DM0, type Live2DM0Seed } from '../../helpers/seed-live2d-m0'

const IDS = { requestId: 'live2d-document-conversion-test', traceId: 'live2d-document-conversion-test' }

const LAYERS_CANVAS = { width: 128, height: 96 }

function layersStateSnapshot() {
  return live2dLayerDocumentStateSchema.parse({
    schema: 'live2d-layer-document/1',
    sourceKind: 'psd_import',
    width: LAYERS_CANVAS.width,
    height: LAYERS_CANVAS.height,
    bindingReadyPsdAssetId: 'psd_source',
    previewSpace: 'layer',
    items: [
      {
        id: 'l_other',
        name: 'other',
        role: 'body',
        bbox: [10, 30, 40, 40],
        visible: true,
        opacity: 1,
        blendMode: 'normal',
        previewAssetId: 'ast_prev_other',
        locked: false
      },
      {
        id: 'l5',
        name: 'bottomwear',
        role: 'clothes',
        bbox: [-4, 40, 76, 104],
        visible: true,
        opacity: 1,
        blendMode: 'normal',
        previewAssetId: 'ast_prev_l5',
        locked: false
      }
    ],
    layerStates: [],
    validation: { passed: true, blockers: [], warnings: [] }
  })
}

function writeSnapshot(ctx: TestApp): { artifactId: string; hash: string } {
  const snapshot = {
    schemaVersion: 'live2d-document-snapshot/1',
    projectVersionId: 'l2dpv_snapshot',
    documentId: 'l2ddoc_snapshot',
    documentKind: 'layers',
    documents: {
      layers: {
        id: 'l2ddoc_snapshot',
        kind: 'layers',
        state: layersStateSnapshot(),
        contentHash: 'c'.repeat(64),
        rowVersion: 2
      }
    }
  }
  const bytes = Buffer.from(JSON.stringify(snapshot), 'utf8')
  const artifactId = sha256Hex(bytes)
  const dir = join(ctx.dataDir, 'agent-artifacts')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, artifactId), bytes)
  return { artifactId, hash: artifactId }
}

async function localMask(blockLeft = 5, blockTop = 48): Promise<Buffer> {
  const block = await sharp({
    create: { width: 10, height: 10, channels: 4, background: { r: 255, g: 255, b: 255, alpha: 1 } }
  })
    .png()
    .toBuffer()
  return sharp({
    create: { width: 80, height: 64, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } }
  })
    .composite([{ input: block, left: blockLeft, top: blockTop }])
    .png()
    .toBuffer()
}

async function docMask(width: number, height: number): Promise<Buffer> {
  return sharp({
    create: { width, height, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } }
  })
    .composite([
      {
        input: await sharp({
          create: { width: 6, height: 6, channels: 4, background: { r: 255, g: 255, b: 255, alpha: 1 } }
        })
          .png()
          .toBuffer(),
        left: 20,
        top: 10
      }
    ])
    .png()
    .toBuffer()
}

async function uploadMask(ctx: TestApp, bytes: Buffer, name: string): Promise<string> {
  const result = await ctx.services.assets.ingestUpload({
    bytes,
    declaredMime: 'image/png',
    originalName: name,
    requestId: IDS.requestId,
    traceId: IDS.traceId
  })
  return result.asset.id
}

function insertAgentRun(
  ctx: TestApp,
  input: {
    id?: string
    documentId: string
    context: Record<string, unknown>
    snapshotRef: { artifactId: string; hash: string } | null
    status?: string
  }
): { id: string; inputHash: string } {
  const id = input.id ?? newId('agentRun')
  const sessionId = newId('agentSession')
  const now = ctx.clock.now()
  ctx.db.prepare('insert into agent_sessions (id, created_at) values (?, ?)').run(sessionId, now)
  const definitionId = 'live2d.layers.optimize'
  const definitionVersion = '7.4.0'
  const inputHash = hashCanonical({
    definitionId,
    definitionVersion,
    scope: { kind: 'live2dDocument', id: input.documentId },
    context: input.context
  })
  ctx.db
    .prepare(
      `insert into agent_runs
       (id, session_id, parent_run_id, definition_id, definition_version, scope_kind, scope_id,
        status, input_hash, context_json, provider_connection_id, provider_model_id, idempotency_key,
        output_json, error_code, created_at, finished_at)
       values (?, ?, null, ?, ?, 'live2dDocument', ?, ?, ?, ?, null, null, ?, null, null, ?, ?)`
    )
    .run(
      id,
      sessionId,
      definitionId,
      definitionVersion,
      input.documentId,
      input.status ?? 'completed',
      inputHash,
      JSON.stringify({ input: input.context, baseHashes: {}, snapshotRef: input.snapshotRef }),
      `idem-${id}`,
      now,
      now
    )
  return { id, inputHash }
}

function insertEditRun(
  ctx: TestApp,
  input: { agentRunId: string; documentId: string; context: Record<string, unknown> }
): string {
  const id = newId('live2dEditRun')
  const now = ctx.clock.now()
  ctx.db
    .prepare(
      `insert into live2d_edit_runs
       (id, agent_run_id, document_id, base_row_version, base_content_hash, intent,
        operation_source, proposal_schema, proposal_hash, context_json, candidate_state_json,
        candidate_operations_json, result_id, before_asset_ids_json, after_asset_ids_json,
        evidence_json, status, created_at, finished_at)
       values (?, ?, ?, 1, ?, 'legacy mask', 'ai', 'live2d-layer-agent-proposal/2', ?, ?, null, null,
               'default', '[]', '[]', '{}', 'accepted', ?, ?)`
    )
    .run(
      id,
      input.agentRunId,
      input.documentId,
      '2'.repeat(64),
      'd'.repeat(64),
      JSON.stringify(input.context),
      now,
      now
    )
  return id
}

function seedContext(seed: Live2DM0Seed, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    projectVersionId: seed.live2dProjectVersionId,
    documentId: seed.documentIds.layers,
    documentKind: 'layers',
    intent: '选区转换',
    selectionMaskAssetId: null,
    selectionLayerId: null,
    targetLayerIds: ['l5'],
    baseRowVersion: 1,
    baseContentHash: '1'.repeat(64),
    ...overrides
  }
}

function contextInputOf(ctx: TestApp, runId: string): Record<string, unknown> {
  const row = ctx.db.prepare('select context_json from agent_runs where id = ?').get(runId) as {
    context_json: string
  }
  return (JSON.parse(row.context_json) as { input: Record<string, unknown> }).input
}

function inputHashOf(ctx: TestApp, runId: string): string {
  return (
    ctx.db.prepare('select input_hash from agent_runs where id = ?').get(runId) as { input_hash: string }
  ).input_hash
}

function editRunContextOf(ctx: TestApp, runId: string): Record<string, unknown> {
  const row = ctx.db.prepare('select context_json from live2d_edit_runs where id = ?').get(runId) as {
    context_json: string
  }
  return JSON.parse(row.context_json) as Record<string, unknown>
}

function assetsCount(ctx: TestApp): number {
  return (ctx.db.prepare('select count(*) as count from assets').get() as { count: number }).count
}

interface LocalMaskScenario {
  ctx: TestApp
  seed: Live2DM0Seed
  oldMaskId: string
  run: { id: string; inputHash: string }
  editRunId: string
  pinnedRun: { id: string; inputHash: string }
}

async function seedLocalMaskScenario(): Promise<LocalMaskScenario> {
  const ctx = await createTestApp()
  const seed = await seedLive2DM0(ctx)
  const snapshot = writeSnapshot(ctx)
  const oldMaskId = await uploadMask(ctx, await localMask(), 'selection-mask.png')
  const run = insertAgentRun(ctx, {
    documentId: seed.documentIds.layers,
    context: seedContext(seed, { selectionMaskAssetId: oldMaskId, selectionLayerId: 'l5' }),
    snapshotRef: snapshot
  })
  const editRunId = insertEditRun(ctx, {
    agentRunId: run.id,
    documentId: seed.documentIds.layers,
    context: {
      projectVersionId: seed.live2dProjectVersionId,
      selectionMaskAssetId: oldMaskId,
      selectionLayerId: 'l5',
      targetLayerIds: ['l5'],
      baseRowVersion: 1,
      baseContentHash: '1'.repeat(64)
    }
  })
  const pinnedRun = insertAgentRun(ctx, {
    documentId: seed.documentIds.layers,
    context: seedContext(seed, {
      pinnedConstraints: [
        {
          editRunId,
          intent: '选区转换',
          targetLayerIds: ['l5'],
          selectionMaskAssetId: oldMaskId,
          summary: null
        }
      ]
    }),
    snapshotRef: snapshot
  })
  return { ctx, seed, oldMaskId, run, editRunId, pinnedRun }
}

function expectedRunInputHash(scopeId: string, context: Record<string, unknown>): string {
  return hashCanonical({
    definitionId: 'live2d.layers.optimize',
    definitionVersion: '7.4.0',
    scope: { kind: 'live2dDocument', id: scopeId },
    context
  })
}

describe('live2d legacy rig document conversion', () => {
  it('repairs legacy dependency-only rig rows once without changing the row version', async () => {
    const ctx = await createTestApp()
    try {
      const seed = await seedLive2DM0(ctx)
      const rigId = seed.documentIds.rig
      const legacyBound = {
        needsRebind: false,
        sourceLayerContentHash: 'b'.repeat(64),
        binderStateAssetId: 'ast_binder_state'
      }
      ctx.db
        .prepare('update live2d_documents set state_json = ?, content_hash = ?, row_version = 7 where id = ?')
        .run(JSON.stringify(legacyBound), hashLive2DDocumentState(legacyBound), rigId)
      const before = ctx.db.prepare('select updated_at from live2d_documents where id = ?').get(rigId) as {
        updated_at: number
      }
      const preflight = preflightLive2DDocumentConversion(ctx.db, { dataDir: ctx.dataDir })
      expect(preflight.rigDocuments).toBe(1)
      const applied = applyLive2DDocumentConversion(ctx.db, {
        dataDir: ctx.dataDir,
        assets: ctx.services.assets
      })
      expect(applied).toMatchObject({ ...preflight, mode: 'apply' })
      const converted = ctx.services.live2dDocuments.get(rigId)
      expect(converted).toMatchObject({
        rowVersion: 7,
        state: {
          ...createLive2DRigDocumentState(),
          needsRebind: false,
          sourceLayerContentHash: 'b'.repeat(64),
          binderStateAssetId: 'ast_binder_state'
        }
      })
      expect(converted.contentHash).toBe(hashLive2DDocumentState(converted.state))
      expect(converted.updatedAt).toBe(before.updated_at)
      const rowAfterFirst = ctx.db.prepare('select * from live2d_documents where id = ?').get(rigId)
      const second = applyLive2DDocumentConversion(ctx.db, {
        dataDir: ctx.dataDir,
        assets: ctx.services.assets
      })
      expect(second).toMatchObject({
        mode: 'apply',
        rigDocuments: 0,
        selectionMasks: 0,
        clearedSelections: 0,
        editRunContexts: 0,
        runContexts: 0,
        skipped: []
      })
      expect(ctx.db.prepare('select * from live2d_documents where id = ?').get(rigId)).toEqual(rowAfterFirst)
    } finally {
      await ctx.close()
    }
  })
})

describe('live2d legacy rig document conversion flags', () => {
  it('keeps rebind flags and drops stale dependency fields from unbound legacy rows', async () => {
    const ctx = await createTestApp()
    try {
      const seed = await seedLive2DM0(ctx)
      const rigId = seed.documentIds.rig
      const legacyUnbound = {
        needsRebind: true,
        sourceLayerContentHash: 'b'.repeat(64),
        binderStateAssetId: ''
      }
      ctx.db
        .prepare('update live2d_documents set state_json = ?, content_hash = ?, row_version = 3 where id = ?')
        .run(JSON.stringify(legacyUnbound), hashLive2DDocumentState(legacyUnbound), rigId)
      applyLive2DDocumentConversion(ctx.db, { dataDir: ctx.dataDir, assets: ctx.services.assets })
      const converted = ctx.services.live2dDocuments.get(rigId)
      expect(converted.state).toEqual({
        ...createLive2DRigDocumentState(),
        needsRebind: true,
        sourceLayerContentHash: null,
        binderStateAssetId: null
      })
      expect(converted.rowVersion).toBe(3)
    } finally {
      await ctx.close()
    }
  })
})

describe('live2d legacy selection mask conversion', () => {
  it('rewrites run, edit-run and pinned selection references with the frozen layer origin', async () => {
    const scenario = await seedLocalMaskScenario()
    const { ctx, seed, oldMaskId, run, editRunId, pinnedRun } = scenario
    try {
      const assetsBefore = assetsCount(ctx)
      const preflight = preflightLive2DDocumentConversion(ctx.db, { dataDir: ctx.dataDir })
      expect(preflight).toMatchObject({
        mode: 'preflight',
        selectionMasks: 1,
        clearedSelections: 0,
        editRunContexts: 1,
        runContexts: 2
      })
      expect(assetsCount(ctx)).toBe(assetsBefore)
      const report = applyLive2DDocumentConversion(ctx.db, {
        dataDir: ctx.dataDir,
        assets: ctx.services.assets
      })
      expect(report).toMatchObject({ mode: 'apply', selectionMasks: 1, clearedSelections: 0 })
      expect(assetsCount(ctx)).toBe(assetsBefore + 1)
      const convertedInput = contextInputOf(ctx, run.id)
      const newMaskId = String(convertedInput.selectionMaskAssetId)
      expect(newMaskId).not.toBe(oldMaskId)
      expect(convertedInput.selectionLayerId).toBeNull()
      expect(editRunContextOf(ctx, editRunId)).toMatchObject({
        selectionMaskAssetId: newMaskId,
        selectionLayerId: null
      })
      expect(contextInputOf(ctx, pinnedRun.id).pinnedConstraints).toEqual([
        {
          editRunId,
          intent: '选区转换',
          targetLayerIds: ['l5'],
          selectionMaskAssetId: newMaskId,
          summary: null
        }
      ])
      expect(inputHashOf(ctx, run.id)).toBe(expectedRunInputHash(seed.documentIds.layers, convertedInput))
      expect(inputHashOf(ctx, run.id)).not.toBe(run.inputHash)
      expect(inputHashOf(ctx, pinnedRun.id)).not.toBe(pinnedRun.inputHash)
    } finally {
      await ctx.close()
    }
  })
})

describe('live2d legacy selection mask offset', () => {
  it('offsets the local mask once into a canvas-sized asset and clips out-of-bounds pixels', async () => {
    const { ctx, run } = await seedLocalMaskScenario()
    try {
      applyLive2DDocumentConversion(ctx.db, { dataDir: ctx.dataDir, assets: ctx.services.assets })
      const newMaskId = String(contextInputOf(ctx, run.id).selectionMaskAssetId)
      const maskAsset = ctx.services.assets.getAsset(newMaskId)
      expect({ width: maskAsset.width, height: maskAsset.height }).toEqual(LAYERS_CANVAS)
      const { data, info } = await sharp(ctx.services.assets.openContent(newMaskId).bytes)
        .ensureAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true })
      expect({ width: info.width, height: info.height }).toEqual(LAYERS_CANVAS)
      const alphaAt = (x: number, y: number): number => data[(y * info.width + x) * 4 + 3] ?? 0
      // l5 冻结原点 [-4, 40]：本地选区 [5,15)×[48,58) 只偏移一次到文档坐标 [1,11)×[88,98)，越界行裁掉。
      expect(alphaAt(1, 88)).toBe(255)
      expect(alphaAt(10, 95)).toBe(255)
      expect(alphaAt(0, 88)).toBe(0)
      expect(alphaAt(11, 88)).toBe(0)
      expect(alphaAt(1, 96)).toBe(0)
      let selected = 0
      for (let index = 3; index < data.length; index += 4) if ((data[index] ?? 0) > 0) selected += 1
      expect(selected).toBe(80)
    } finally {
      await ctx.close()
    }
  })
})

describe('live2d legacy selection mask idempotency', () => {
  it('does not regenerate assets or rewrite converted rows on a second apply', async () => {
    const { ctx } = await seedLocalMaskScenario()
    try {
      applyLive2DDocumentConversion(ctx.db, { dataDir: ctx.dataDir, assets: ctx.services.assets })
      const assetsAfterFirst = assetsCount(ctx)
      const runRows = ctx.db.prepare('select id, context_json, input_hash from agent_runs order by id').all()
      const editRows = ctx.db.prepare('select id, context_json from live2d_edit_runs order by id').all()
      const second = applyLive2DDocumentConversion(ctx.db, {
        dataDir: ctx.dataDir,
        assets: ctx.services.assets
      })
      expect(second).toMatchObject({
        mode: 'apply',
        rigDocuments: 0,
        selectionMasks: 0,
        clearedSelections: 0,
        editRunContexts: 0,
        runContexts: 0,
        skipped: []
      })
      expect(assetsCount(ctx)).toBe(assetsAfterFirst)
      expect(ctx.db.prepare('select id, context_json, input_hash from agent_runs order by id').all()).toEqual(
        runRows
      )
      expect(ctx.db.prepare('select id, context_json from live2d_edit_runs order by id').all()).toEqual(
        editRows
      )
    } finally {
      await ctx.close()
    }
  })
})

describe('live2d legacy selection mask normalization and clearing', () => {
  it('normalizes document-space masks and clears masks without a reliable origin', async () => {
    const ctx = await createTestApp()
    try {
      const seed = await seedLive2DM0(ctx)
      const snapshot = writeSnapshot(ctx)
      const docMaskId = await uploadMask(ctx, await docMask(128, 96), 'doc-mask.png')
      const localMaskId = await uploadMask(ctx, await localMask(), 'local-mask.png')
      const normalizedRun = insertAgentRun(ctx, {
        documentId: seed.documentIds.layers,
        context: seedContext(seed, { selectionMaskAssetId: docMaskId }),
        snapshotRef: snapshot
      })
      const unreliableRun = insertAgentRun(ctx, {
        documentId: seed.documentIds.layers,
        context: seedContext(seed, { selectionMaskAssetId: localMaskId, selectionLayerId: 'l_missing' }),
        snapshotRef: snapshot
      })
      const pendingRun = insertAgentRun(ctx, {
        documentId: seed.documentIds.layers,
        context: seedContext(seed, { selectionMaskAssetId: localMaskId, selectionLayerId: 'l5' }),
        snapshotRef: snapshot,
        status: 'running'
      })
      ctx.db
        .prepare(
          `update agent_runs set context_json = json_remove(context_json, '$.input.selectionLayerId') where id = ?`
        )
        .run(normalizedRun.id)
      const assetsBefore = assetsCount(ctx)
      const report = applyLive2DDocumentConversion(ctx.db, {
        dataDir: ctx.dataDir,
        assets: ctx.services.assets
      })
      expect(report).toMatchObject({
        selectionMasks: 0,
        clearedSelections: 1,
        runContexts: 2,
        skipped: [{ kind: 'run', id: pendingRun.id, reason: 'pending_run' }]
      })
      expect(assetsCount(ctx)).toBe(assetsBefore)
      expect(contextInputOf(ctx, normalizedRun.id)).toMatchObject({
        selectionMaskAssetId: docMaskId,
        selectionLayerId: null
      })
      expect(contextInputOf(ctx, unreliableRun.id)).toMatchObject({
        selectionMaskAssetId: null,
        selectionLayerId: null
      })
      expect(contextInputOf(ctx, pendingRun.id)).toMatchObject({
        selectionMaskAssetId: localMaskId,
        selectionLayerId: 'l5'
      })
    } finally {
      await ctx.close()
    }
  })
})
