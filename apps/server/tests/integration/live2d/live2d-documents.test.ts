import { describe, expect, it } from 'vitest'
import {
  createLive2DRigDocumentState,
  newId,
  type Live2DDocumentDto,
  type Live2DEditOperationDto,
  type Live2DRigDocumentState
} from '@agent2live/contracts'
import type { AppError } from '../../../src/platform/errors'
import {
  applyLive2DDocumentConversion,
  preflightLive2DDocumentConversion
} from '../../../src/domains/live2d/document-conversion'
import { hashLive2DDocumentState } from '../../../src/domains/live2d/state'
import type { RequestIds } from '../../../src/platform/services/request-ids'
import { createTestApp, type TestApp } from '../../helpers/app'
import { seedLive2DM0, type Live2DM0Seed } from '../../helpers/seed-live2d-m0'

const IDS: RequestIds = { requestId: 'live2d-documents-test', traceId: 'live2d-documents-test' }

interface ProblemJson {
  error: { code: string; details: Record<string, unknown> }
}

interface AuditRow {
  target_type: string
  target_id: string
  before_hash: string | null
  after_hash: string | null
  metadata_json: string
}

interface HttpDocument {
  id: string
  kind: string
  state: Record<string, unknown>
  contentHash: string
  createdAt: string
  updatedAt: string
  rowVersion: number
}

interface HttpOperation {
  id: string
  documentId: string
  sequence: number
  source: string
  status: string
  resultRowVersion: number
  createdAt: string
  undoneAt: string | null
}

function thrownError(run: () => unknown): AppError {
  try {
    run()
  } catch (error) {
    return error as AppError
  }
  throw new Error('expected the call to throw')
}

async function fixture(): Promise<{ ctx: TestApp; seed: Live2DM0Seed }> {
  const ctx = await createTestApp()
  const seed = await seedLive2DM0(ctx)
  return { ctx, seed }
}

function documentOf(ctx: TestApp, documentId: string): Live2DDocumentDto {
  return ctx.services.live2dDocuments.get(documentId)
}

/** 图层文档的写入路径要求完整合法的图层状态；测试只关心内容 hash 的变化。 */
function layerDocumentContent(): Record<string, unknown> {
  return {
    schema: 'live2d-layer-document/1',
    sourceKind: 'psd_import',
    width: 64,
    height: 64,
    bindingReadyPsdAssetId: 'psd_asset',
    previewSpace: 'document',
    layerStates: [],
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
}

function operationsOf(ctx: TestApp, documentId: string): Live2DEditOperationDto[] {
  return ctx.services.live2dDocuments.listOperations(documentId)
}

function auditRowsOf(ctx: TestApp, action: string): AuditRow[] {
  return ctx.db
    .prepare(
      `select target_type, target_id, before_hash, after_hash, metadata_json
       from audit_events where action = ? order by seq`
    )
    .all(action) as AuditRow[]
}

function auditMetadata(row: AuditRow): Record<string, unknown> {
  return JSON.parse(row.metadata_json) as Record<string, unknown>
}

function documentEvents(ctx: TestApp) {
  return ctx.eventStore.listAfter(0).filter((event) => event.type.startsWith('live2d.document.'))
}

function operationRow(ctx: TestApp, operationId: string): Record<string, unknown> {
  return ctx.db
    .prepare(
      `select before_state_json, after_state_json, before_hash, after_hash, status, undone_at
       from live2d_edit_operations where id = ?`
    )
    .get(operationId) as Record<string, unknown>
}

function operationCount(ctx: TestApp, documentId: string): number {
  const row = ctx.db
    .prepare('select count(*) as count from live2d_edit_operations where document_id = ?')
    .get(documentId) as { count: number }
  return row.count
}

describe('live2d document service', () => {
  it('exposes the current rig document schema after startup conversion', async () => {
    const { ctx, seed } = await fixture()
    try {
      expect(documentOf(ctx, seed.documentIds.rig).state).toMatchObject({
        schema: 'live2d-rig-document/1'
      })
    } finally {
      await ctx.close()
    }
  })

  it('patch writes state, content hash and row version with one applied operation', async () => {
    const { ctx, seed } = await fixture()
    try {
      const initial = documentOf(ctx, seed.documentIds.preparation)
      expect(initial).toMatchObject({
        kind: 'preparation',
        state: {},
        contentHash: hashLive2DDocumentState({}),
        rowVersion: 1
      })
      const layersBefore = documentOf(ctx, seed.documentIds.layers)
      const rigBefore = documentOf(ctx, seed.documentIds.rig)

      ctx.clock.advance(1_000)
      const nextState = { acceptance: { passed: true }, layers: [{ id: 'face' }] }
      const patched = ctx.services.live2dDocuments.patch(
        initial.id,
        { state: nextState },
        initial.rowVersion,
        IDS
      )
      expect(patched).toEqual({
        ...initial,
        state: nextState,
        contentHash: hashLive2DDocumentState(nextState),
        updatedAt: ctx.clock.now(),
        rowVersion: 2
      })

      const operations = operationsOf(ctx, initial.id)
      expect(operations).toHaveLength(1)
      expect(operations[0]).toMatchObject({
        documentId: initial.id,
        sequence: 1,
        source: 'manual',
        status: 'applied',
        resultRowVersion: 2,
        createdAt: ctx.clock.now(),
        undoneAt: null
      })
      const row = operationRow(ctx, operations[0]!.id)
      expect(row).toMatchObject({
        before_state_json: '{}',
        after_state_json: JSON.stringify(nextState),
        before_hash: hashLive2DDocumentState({}),
        after_hash: hashLive2DDocumentState(nextState),
        status: 'applied',
        undone_at: null
      })
      expect(JSON.parse(row.after_state_json as string)).toEqual(nextState)

      expect(documentOf(ctx, layersBefore.id)).toEqual(layersBefore)
      expect(documentOf(ctx, rigBefore.id)).toEqual(rigBefore)
    } finally {
      await ctx.close()
    }
  })

  it('a patch whose canonical hash is unchanged writes nothing', async () => {
    const { ctx, seed } = await fixture()
    try {
      const initial = documentOf(ctx, seed.documentIds.preparation)
      const eventsBefore = ctx.eventStore.listAfter(0).length
      const auditBefore = auditRowsOf(ctx, 'live2d_document.updated').length

      const unchanged = ctx.services.live2dDocuments.patch(initial.id, { state: {} }, 1, IDS)
      expect(unchanged).toEqual(initial)
      expect(operationsOf(ctx, initial.id)).toHaveLength(0)
      expect(ctx.eventStore.listAfter(0)).toHaveLength(eventsBefore)
      expect(auditRowsOf(ctx, 'live2d_document.updated')).toHaveLength(auditBefore)

      const patched = ctx.services.live2dDocuments.patch(initial.id, { state: { alpha: 1, beta: 2 } }, 1, IDS)
      const reordered = ctx.services.live2dDocuments.patch(
        initial.id,
        { state: { beta: 2, alpha: 1 } },
        patched.rowVersion,
        IDS
      )
      expect(reordered).toEqual(patched)
      expect(operationsOf(ctx, initial.id)).toHaveLength(1)
      expect(operationCount(ctx, initial.id)).toBe(1)
    } finally {
      await ctx.close()
    }
  })

  it('undo restores before state and redo restores after state in sequence order', async () => {
    const { ctx, seed } = await fixture()
    try {
      const initial = documentOf(ctx, seed.documentIds.preparation)
      const first = ctx.services.live2dDocuments.patch(
        initial.id,
        { state: { value: 1 } },
        initial.rowVersion,
        IDS
      )
      const second = ctx.services.live2dDocuments.patch(
        initial.id,
        { state: { value: 2 } },
        first.rowVersion,
        IDS
      )

      ctx.clock.advance(2_000)
      const undoneSecond = ctx.services.live2dDocuments.undo(initial.id, second.rowVersion, IDS)
      expect(undoneSecond).toMatchObject({
        state: { value: 1 },
        contentHash: hashLive2DDocumentState({ value: 1 }),
        rowVersion: 4,
        updatedAt: ctx.clock.now()
      })
      let operations = operationsOf(ctx, initial.id)
      expect(operations.map((operation) => operation.status)).toEqual(['applied', 'undone'])
      expect(operations[1]).toMatchObject({ undoneAt: ctx.clock.now(), resultRowVersion: 3 })

      const undoneFirst = ctx.services.live2dDocuments.undo(initial.id, undoneSecond.rowVersion, IDS)
      expect(undoneFirst).toMatchObject({
        state: {},
        contentHash: hashLive2DDocumentState({}),
        rowVersion: 5
      })
      operations = operationsOf(ctx, initial.id)
      expect(operations.map((operation) => operation.sequence)).toEqual([1, 2])
      expect(operations.map((operation) => operation.status)).toEqual(['undone', 'undone'])
      expect(operations.every((operation) => operation.undoneAt === ctx.clock.now())).toBe(true)

      const redoneFirst = ctx.services.live2dDocuments.redo(initial.id, undoneFirst.rowVersion, IDS)
      expect(redoneFirst).toMatchObject({
        state: { value: 1 },
        contentHash: hashLive2DDocumentState({ value: 1 }),
        rowVersion: 6
      })
      operations = operationsOf(ctx, initial.id)
      expect(operations.map((operation) => operation.status)).toEqual(['applied', 'undone'])
      expect(operations[0]?.undoneAt).toBeNull()

      // redo picks the lowest-sequence undone operation, so op 2 comes next.
      const redoneSecond = ctx.services.live2dDocuments.redo(initial.id, redoneFirst.rowVersion, IDS)
      expect(redoneSecond).toMatchObject({
        state: { value: 2 },
        contentHash: hashLive2DDocumentState({ value: 2 }),
        rowVersion: 7
      })
      operations = operationsOf(ctx, initial.id)
      expect(operations.map((operation) => operation.status)).toEqual(['applied', 'applied'])
      expect(operations.map((operation) => operation.undoneAt)).toEqual([null, null])

      const nothingToRedo = thrownError(() =>
        ctx.services.live2dDocuments.redo(initial.id, redoneSecond.rowVersion, IDS)
      )
      expect(nothingToRedo.code).toBe('REQUEST_INVALID')
      expect(nothingToRedo.details).toEqual({ reason: 'nothing to redo' })

      const undoOne = ctx.services.live2dDocuments.undo(initial.id, redoneSecond.rowVersion, IDS)
      const undoTwo = ctx.services.live2dDocuments.undo(initial.id, undoOne.rowVersion, IDS)
      expect(undoTwo.state).toEqual({})
      const nothingToUndo = thrownError(() =>
        ctx.services.live2dDocuments.undo(initial.id, undoTwo.rowVersion, IDS)
      )
      expect(nothingToUndo.code).toBe('REQUEST_INVALID')
      expect(nothingToUndo.details).toEqual({ reason: 'nothing to undo' })
    } finally {
      await ctx.close()
    }
  })

  it('a new edit after undo discards the undone operations', async () => {
    const { ctx, seed } = await fixture()
    try {
      const initial = documentOf(ctx, seed.documentIds.preparation)
      const first = ctx.services.live2dDocuments.patch(
        initial.id,
        { state: { value: 1 } },
        initial.rowVersion,
        IDS
      )
      const second = ctx.services.live2dDocuments.patch(
        initial.id,
        { state: { value: 2 } },
        first.rowVersion,
        IDS
      )
      const undone = ctx.services.live2dDocuments.undo(initial.id, second.rowVersion, IDS)

      const branched = ctx.services.live2dDocuments.patch(
        initial.id,
        { state: { value: 3 } },
        undone.rowVersion,
        IDS
      )
      expect(branched).toMatchObject({ state: { value: 3 }, rowVersion: 5 })
      const operations = operationsOf(ctx, initial.id)
      expect(operations.map((operation) => operation.sequence)).toEqual([1, 2, 3])
      expect(operations.map((operation) => operation.status)).toEqual(['applied', 'discarded', 'applied'])
      expect(operations[1]?.undoneAt).toBeNull()
      expect(operations[2]).toMatchObject({ resultRowVersion: 5, undoneAt: null })

      const nothingToRedo = thrownError(() =>
        ctx.services.live2dDocuments.redo(initial.id, branched.rowVersion, IDS)
      )
      expect(nothingToRedo.code).toBe('REQUEST_INVALID')
      expect(nothingToRedo.details).toEqual({ reason: 'nothing to redo' })

      const undoneBranch = ctx.services.live2dDocuments.undo(initial.id, branched.rowVersion, IDS)
      expect(undoneBranch.state).toEqual({ value: 1 })
    } finally {
      await ctx.close()
    }
  })

  it('keeps exactly the latest 50 operations and drops the evicted range', async () => {
    const { ctx, seed } = await fixture()
    try {
      let document = documentOf(ctx, seed.documentIds.preparation)
      for (let index = 0; index < 51; index++) {
        document = ctx.services.live2dDocuments.patch(
          document.id,
          { state: { value: index } },
          document.rowVersion,
          IDS
        )
      }
      expect(document).toMatchObject({ state: { value: 50 }, rowVersion: 52 })
      const operations = operationsOf(ctx, document.id)
      expect(operations).toHaveLength(50)
      expect(operations[0]?.sequence).toBe(2)
      expect(operations.at(-1)?.sequence).toBe(51)
      expect(operationCount(ctx, document.id)).toBe(50)

      for (let index = 0; index < 50; index++) {
        document = ctx.services.live2dDocuments.undo(document.id, document.rowVersion, IDS)
      }
      expect(document).toMatchObject({ state: { value: 0 }, rowVersion: 102 })
      expect(operationsOf(ctx, document.id).every((operation) => operation.status === 'undone')).toBe(true)
      const exhausted = thrownError(() =>
        ctx.services.live2dDocuments.undo(document.id, document.rowVersion, IDS)
      )
      expect(exhausted.code).toBe('REQUEST_INVALID')
      expect(exhausted.details).toEqual({ reason: 'nothing to undo' })
    } finally {
      await ctx.close()
    }
  })

  it('rejects stale revisions and malformed or unknown document ids', async () => {
    const { ctx, seed } = await fixture()
    try {
      const document = documentOf(ctx, seed.documentIds.preparation)
      const stalePatch = thrownError(() =>
        ctx.services.live2dDocuments.patch(document.id, { state: { value: 1 } }, 2, IDS)
      )
      expect(stalePatch.code).toBe('ROW_VERSION_CONFLICT')
      expect(stalePatch.details).toEqual({ expected: 2, actual: 1 })

      const patched = ctx.services.live2dDocuments.patch(
        document.id,
        { state: { value: 1 } },
        document.rowVersion,
        IDS
      )
      const staleUndo = thrownError(() =>
        ctx.services.live2dDocuments.undo(document.id, document.rowVersion, IDS)
      )
      expect(staleUndo.code).toBe('ROW_VERSION_CONFLICT')
      expect(staleUndo.details).toEqual({ expected: 1, actual: 2 })
      const staleRedo = thrownError(() =>
        ctx.services.live2dDocuments.redo(document.id, document.rowVersion, IDS)
      )
      expect(staleRedo.code).toBe('ROW_VERSION_CONFLICT')
      expect(staleRedo.details).toEqual({ expected: 1, actual: 2 })
      expect(documentOf(ctx, document.id)).toEqual(patched)

      const unknownId = newId('live2dDocument')
      for (const documentId of ['not-a-document-id', unknownId, seed.live2dProjectVersionId]) {
        const calls: Array<() => unknown> = [
          () => documentOf(ctx, documentId),
          () => ctx.services.live2dDocuments.patch(documentId, { state: {} }, 1, IDS),
          () => ctx.services.live2dDocuments.undo(documentId, 1, IDS),
          () => ctx.services.live2dDocuments.redo(documentId, 1, IDS),
          () => operationsOf(ctx, documentId)
        ]
        for (const call of calls) {
          const error = thrownError(call)
          expect(error.code).toBe('RESOURCE_NOT_FOUND')
          expect(error.details).toEqual({ resource: 'live2dDocument' })
        }
      }
    } finally {
      await ctx.close()
    }
  })

  it('undo and redo only touch the requested document', async () => {
    const { ctx, seed } = await fixture()
    try {
      const preparation = documentOf(ctx, seed.documentIds.preparation)
      const layers = documentOf(ctx, seed.documentIds.layers)
      ctx.services.live2dDocuments.patch(preparation.id, { state: { value: 1 } }, 1, IDS)

      const nothingToUndo = thrownError(() =>
        ctx.services.live2dDocuments.undo(layers.id, layers.rowVersion, IDS)
      )
      expect(nothingToUndo.code).toBe('REQUEST_INVALID')
      expect(nothingToUndo.details).toEqual({ reason: 'nothing to undo' })
      const nothingToRedo = thrownError(() =>
        ctx.services.live2dDocuments.redo(layers.id, layers.rowVersion, IDS)
      )
      expect(nothingToRedo.code).toBe('REQUEST_INVALID')
      expect(nothingToRedo.details).toEqual({ reason: 'nothing to redo' })

      expect(documentOf(ctx, layers.id)).toEqual(layers)
      expect(operationsOf(ctx, layers.id)).toHaveLength(0)
      const preparationOperations = operationsOf(ctx, preparation.id)
      expect(preparationOperations).toHaveLength(1)
      expect(preparationOperations[0]).toMatchObject({ status: 'applied', source: 'manual' })
    } finally {
      await ctx.close()
    }
  })

  it('a layers edit marks the rig document for rebind without rig history', async () => {
    const { ctx, seed } = await fixture()
    try {
      const layers = documentOf(ctx, seed.documentIds.layers)
      const rig = documentOf(ctx, seed.documentIds.rig)
      const rigState = {
        schema: 'live2d-rig-document/1',
        sourceLayerContentHash: null,
        needsRebind: true,
        binderStateAssetId: null,
        parameters: [{ id: 'ParamAngleX', min: -30, max: 30, defaultValue: 0 }],
        parts: [],
        deformers: [],
        physics: null,
        validation: { passed: true, blockers: [], warnings: [] }
      }
      const rigEdited = ctx.services.live2dDocuments.patch(rig.id, { state: rigState }, 1, IDS)
      expect(documentOf(ctx, layers.id)).toEqual(layers)

      ctx.clock.advance(3_000)
      const rigOperationsBefore = operationsOf(ctx, rig.id)
      const layerState = layerDocumentContent()
      const patched = ctx.services.live2dDocuments.patch(
        layers.id,
        { state: layerState },
        layers.rowVersion,
        IDS
      )
      const layerHash = hashLive2DDocumentState(layerState)
      const expectedRigState = {
        ...rigState,
        needsRebind: true,
        sourceLayerContentHash: null
      }
      const invalidated = documentOf(ctx, rig.id)
      expect(invalidated).toMatchObject({
        kind: 'rig',
        state: expectedRigState,
        contentHash: hashLive2DDocumentState(expectedRigState),
        rowVersion: rigEdited.rowVersion + 1,
        updatedAt: ctx.clock.now(),
        createdAt: rig.createdAt
      })
      // 失效不向绑定文档追加操作：手动绑定留下的历史保持原样。
      expect(operationsOf(ctx, rig.id)).toEqual(rigOperationsBefore)
      expect(operationsOf(ctx, layers.id)).toHaveLength(1)

      const rigAudits = auditRowsOf(ctx, 'live2d_rig.rebind_required')
      expect(rigAudits).toHaveLength(1)
      expect(rigAudits[0]).toMatchObject({
        target_type: 'live2d_document',
        target_id: rig.id,
        before_hash: rigEdited.contentHash,
        after_hash: invalidated.contentHash
      })
      expect(auditMetadata(rigAudits[0]!)).toEqual({
        live2dProjectVersionId: seed.live2dProjectVersionId,
        documentKind: 'rig',
        sourceLayerContentHash: null,
        rowVersion: invalidated.rowVersion
      })

      const events = documentEvents(ctx)
      expect(events.map((event) => event.payload as { documentId: string })).toMatchObject([
        { documentId: rig.id },
        { documentId: rig.id },
        { documentId: layers.id }
      ])
      expect(events.map((event) => event.type)).toEqual([
        'live2d.document.updated',
        'live2d.document.updated',
        'live2d.document.updated'
      ])
      const rigInvalidationEvent = events[1]!
      expect(rigInvalidationEvent).toMatchObject({
        scopeKind: 'project',
        scopeId: seed.live2dProjectId
      })
      expect(rigInvalidationEvent.payload).toEqual({
        live2dProjectId: seed.live2dProjectId,
        versionId: seed.live2dProjectVersionId,
        documentId: rig.id,
        documentKind: 'rig',
        previousContentHash: rigEdited.contentHash,
        contentHash: invalidated.contentHash,
        rowVersion: invalidated.rowVersion,
        needsRebind: true,
        sourceLayerContentHash: null
      })

      const undone = ctx.services.live2dDocuments.undo(layers.id, patched.rowVersion, IDS)
      expect(undone.state).toEqual({})
      const rigAfterUndo = documentOf(ctx, rig.id)
      expect(rigAfterUndo).toMatchObject({
        state: {
          ...rigState,
          needsRebind: true,
          sourceLayerContentHash: null
        },
        rowVersion: invalidated.rowVersion + 1
      })
      expect(operationsOf(ctx, rig.id)).toEqual(rigOperationsBefore)
      expect(auditRowsOf(ctx, 'live2d_rig.rebind_required')).toHaveLength(2)

      const redone = ctx.services.live2dDocuments.redo(layers.id, undone.rowVersion, IDS)
      expect(redone.state).toEqual(layerState)
      const rigAfterRedo = documentOf(ctx, rig.id)
      expect(rigAfterRedo).toMatchObject({
        state: expectedRigState,
        rowVersion: rigAfterUndo.rowVersion + 1
      })
      expect(operationsOf(ctx, rig.id)).toEqual(rigOperationsBefore)
      expect(auditRowsOf(ctx, 'live2d_rig.rebind_required')).toHaveLength(3)
    } finally {
      await ctx.close()
    }
  })

  it('a layers edit keeps a fresh rig document as a complete unbound document', async () => {
    const { ctx, seed } = await fixture()
    try {
      const layers = documentOf(ctx, seed.documentIds.layers)
      const rig = documentOf(ctx, seed.documentIds.rig)
      expect(operationsOf(ctx, rig.id)).toHaveLength(0)

      const layerState = layerDocumentContent()
      ctx.services.live2dDocuments.patch(layers.id, { state: layerState }, layers.rowVersion, IDS)
      const layerHash = hashLive2DDocumentState(layerState)
      expect(documentOf(ctx, rig.id)).toMatchObject({
        state: {
          schema: 'live2d-rig-document/1',
          needsRebind: true,
          sourceLayerContentHash: null,
          binderStateAssetId: null,
          parameters: [],
          parts: [],
          deformers: [],
          physics: null,
          validation: { passed: true, blockers: [], warnings: [] }
        },
        rowVersion: 2
      })
      expect(operationsOf(ctx, rig.id)).toHaveLength(0)

      const audits = auditRowsOf(ctx, 'live2d_rig.rebind_required')
      expect(audits).toHaveLength(1)
      expect(audits[0]).toMatchObject({ target_type: 'live2d_document', target_id: rig.id })
      const rigEvents = documentEvents(ctx).filter(
        (event) => (event.payload as { documentId: string }).documentId === rig.id
      )
      expect(rigEvents).toHaveLength(1)
      expect(rigEvents[0]?.payload).toMatchObject({
        documentKind: 'rig',
        needsRebind: true,
        sourceLayerContentHash: null,
        rowVersion: 2
      })
    } finally {
      await ctx.close()
    }
  })

  it('a layers edit preserves the old bound hash instead of replacing it with the current layer', async () => {
    const { ctx, seed } = await fixture()
    try {
      const rig = documentOf(ctx, seed.documentIds.rig)
      const layers = documentOf(ctx, seed.documentIds.layers)
      const oldLayerHash = layers.contentHash
      const bound: Live2DRigDocumentState = {
        ...createLive2DRigDocumentState(),
        needsRebind: false,
        sourceLayerContentHash: oldLayerHash
      }
      ctx.services.live2dDocuments.patch(rig.id, { state: bound }, rig.rowVersion, IDS)

      const nextLayerState = layerDocumentContent()
      ctx.services.live2dDocuments.patch(layers.id, { state: nextLayerState }, layers.rowVersion, IDS)
      expect(documentOf(ctx, rig.id)).toMatchObject({
        state: {
          needsRebind: true,
          sourceLayerContentHash: oldLayerHash
        }
      })
    } finally {
      await ctx.close()
    }
  })

  it('records ID-and-hash-only audit metadata and events for edits, undo and redo', async () => {
    const { ctx, seed } = await fixture()
    try {
      const document = documentOf(ctx, seed.documentIds.preparation)
      const originalHash = document.contentHash
      const patched = ctx.services.live2dDocuments.patch(
        document.id,
        { state: { value: 1 } },
        document.rowVersion,
        IDS
      )
      const patchedHash = patched.contentHash
      const undone = ctx.services.live2dDocuments.undo(document.id, patched.rowVersion, IDS)
      const redone = ctx.services.live2dDocuments.redo(document.id, undone.rowVersion, IDS)
      expect(redone.state).toEqual({ value: 1 })

      const updated = auditRowsOf(ctx, 'live2d_document.updated')
      const undoneRows = auditRowsOf(ctx, 'live2d_document.undone')
      const redoneRows = auditRowsOf(ctx, 'live2d_document.redone')
      expect(updated).toHaveLength(1)
      expect(undoneRows).toHaveLength(1)
      expect(redoneRows).toHaveLength(1)
      expect(updated[0]).toMatchObject({
        target_type: 'live2d_document',
        target_id: document.id,
        before_hash: originalHash,
        after_hash: patchedHash
      })
      expect(undoneRows[0]).toMatchObject({
        target_type: 'live2d_document',
        target_id: document.id,
        before_hash: patchedHash,
        after_hash: originalHash
      })
      expect(redoneRows[0]).toMatchObject({
        target_type: 'live2d_document',
        target_id: document.id,
        before_hash: originalHash,
        after_hash: patchedHash
      })
      expect(Object.keys(auditMetadata(updated[0]!)).sort()).toEqual([
        'documentKind',
        'live2dProjectVersionId',
        'operationCount',
        'operationSequence',
        'rowVersion'
      ])
      expect(auditMetadata(updated[0]!)).toEqual({
        live2dProjectVersionId: seed.live2dProjectVersionId,
        documentKind: 'preparation',
        operationSequence: 1,
        operationCount: 1,
        rowVersion: 2
      })
      expect(auditMetadata(undoneRows[0]!)).toEqual({
        live2dProjectVersionId: seed.live2dProjectVersionId,
        documentKind: 'preparation',
        operationSequence: 1,
        operationCount: 1,
        rowVersion: 3
      })
      expect(auditMetadata(redoneRows[0]!)).toEqual({
        live2dProjectVersionId: seed.live2dProjectVersionId,
        documentKind: 'preparation',
        operationSequence: 1,
        operationCount: 1,
        rowVersion: 4
      })
      for (const row of [...updated, ...undoneRows, ...redoneRows]) {
        expect(row.metadata_json).not.toContain('"state"')
        expect(row.metadata_json).not.toContain('value')
      }

      const events = documentEvents(ctx)
      expect(events.map((event) => event.type)).toEqual([
        'live2d.document.updated',
        'live2d.document.undone',
        'live2d.document.redone'
      ])
      expect(events.every((event) => event.scopeKind === 'project')).toBe(true)
      expect(events.every((event) => event.scopeId === seed.live2dProjectId)).toBe(true)
      expect(events[0]?.payload).toEqual({
        live2dProjectId: seed.live2dProjectId,
        versionId: seed.live2dProjectVersionId,
        documentId: document.id,
        documentKind: 'preparation',
        previousContentHash: originalHash,
        contentHash: patchedHash,
        rowVersion: 2,
        operationSequence: 1,
        operationCount: 1
      })
      expect(events[1]?.payload).toMatchObject({
        documentId: document.id,
        previousContentHash: patchedHash,
        contentHash: originalHash,
        rowVersion: 3,
        operationSequence: 1
      })
      expect(events[2]?.payload).toMatchObject({
        documentId: document.id,
        previousContentHash: originalHash,
        contentHash: patchedHash,
        rowVersion: 4,
        operationSequence: 1
      })
    } finally {
      await ctx.close()
    }
  })
})

describe('live2d document routes', () => {
  it('serves a document, applies edits, and moves through undo and redo over HTTP', async () => {
    const { ctx, seed } = await fixture()
    try {
      const documentId = seed.documentIds.preparation
      const documentUrl = `/api/v1/live2d-documents/${documentId}`
      const fetched = await ctx.app.inject({ method: 'GET', url: documentUrl, headers: ctx.auth })
      expect(fetched.statusCode).toBe(200)
      expect(fetched.headers.etag).toBe('"1"')
      const initial = fetched.json<HttpDocument>()
      expect(initial).toMatchObject({ id: documentId, kind: 'preparation', state: {}, rowVersion: 1 })
      expect(Number.isNaN(Date.parse(initial.createdAt))).toBe(false)
      expect(Number.isNaN(Date.parse(initial.updatedAt))).toBe(false)

      const withoutMatch = await ctx.app.inject({
        method: 'PATCH',
        url: documentUrl,
        headers: ctx.auth,
        payload: { state: { value: 1 } }
      })
      expect(withoutMatch.statusCode).toBe(428)
      expect(withoutMatch.json<ProblemJson>().error.code).toBe('PRECONDITION_REQUIRED')

      const invalidBody = await ctx.app.inject({
        method: 'PATCH',
        url: documentUrl,
        headers: { ...ctx.auth, 'if-match': '"1"' },
        payload: { state: [] }
      })
      expect(invalidBody.statusCode).toBe(400)
      expect(invalidBody.json<ProblemJson>().error.code).toBe('REQUEST_INVALID')

      const stale = await ctx.app.inject({
        method: 'PATCH',
        url: documentUrl,
        headers: { ...ctx.auth, 'if-match': '"2"' },
        payload: { state: { value: 1 } }
      })
      expect(stale.statusCode).toBe(409)
      expect(stale.json<ProblemJson>().error).toMatchObject({
        code: 'ROW_VERSION_CONFLICT',
        details: { expected: 2, actual: 1 }
      })

      const patched = await ctx.app.inject({
        method: 'PATCH',
        url: documentUrl,
        headers: { ...ctx.auth, 'if-match': '"1"' },
        payload: { state: { value: 1 } }
      })
      expect(patched.statusCode).toBe(200)
      expect(patched.headers.etag).toBe('"2"')
      expect(patched.json<HttpDocument>()).toMatchObject({
        state: { value: 1 },
        contentHash: hashLive2DDocumentState({ value: 1 }),
        rowVersion: 2
      })

      const listed = await ctx.app.inject({
        method: 'GET',
        url: `${documentUrl}/operations`,
        headers: ctx.auth
      })
      expect(listed.statusCode).toBe(200)
      const appliedOperations = listed.json<{ items: HttpOperation[] }>().items
      expect(appliedOperations).toHaveLength(1)
      expect(appliedOperations[0]).toMatchObject({
        documentId,
        sequence: 1,
        source: 'manual',
        status: 'applied',
        resultRowVersion: 2,
        undoneAt: null
      })
      expect(Number.isNaN(Date.parse(appliedOperations[0]!.createdAt))).toBe(false)

      const undoWithoutMatch = await ctx.app.inject({
        method: 'POST',
        url: `${documentUrl}/undo`,
        headers: ctx.auth
      })
      expect(undoWithoutMatch.statusCode).toBe(428)
      expect(undoWithoutMatch.json<ProblemJson>().error.code).toBe('PRECONDITION_REQUIRED')

      const undoStale = await ctx.app.inject({
        method: 'POST',
        url: `${documentUrl}/undo`,
        headers: { ...ctx.auth, 'if-match': '"1"' }
      })
      expect(undoStale.statusCode).toBe(409)
      expect(undoStale.json<ProblemJson>().error.code).toBe('ROW_VERSION_CONFLICT')

      const undone = await ctx.app.inject({
        method: 'POST',
        url: `${documentUrl}/undo`,
        headers: { ...ctx.auth, 'if-match': '"2"' }
      })
      expect(undone.statusCode).toBe(200)
      expect(undone.headers.etag).toBe('"3"')
      expect(undone.json<HttpDocument>()).toMatchObject({ state: {}, rowVersion: 3 })

      const listedAfterUndo = await ctx.app.inject({
        method: 'GET',
        url: `${documentUrl}/operations`,
        headers: ctx.auth
      })
      const undoneOperations = listedAfterUndo.json<{ items: HttpOperation[] }>().items
      expect(undoneOperations[0]).toMatchObject({ status: 'undone', resultRowVersion: 2 })
      expect(undoneOperations[0]?.undoneAt).not.toBeNull()
      expect(Number.isNaN(Date.parse(undoneOperations[0]!.undoneAt!))).toBe(false)

      const redone = await ctx.app.inject({
        method: 'POST',
        url: `${documentUrl}/redo`,
        headers: { ...ctx.auth, 'if-match': '"3"' }
      })
      expect(redone.statusCode).toBe(200)
      expect(redone.headers.etag).toBe('"4"')
      expect(redone.json<HttpDocument>()).toMatchObject({ state: { value: 1 }, rowVersion: 4 })

      const nothingToRedo = await ctx.app.inject({
        method: 'POST',
        url: `${documentUrl}/redo`,
        headers: { ...ctx.auth, 'if-match': '"4"' }
      })
      expect(nothingToRedo.statusCode).toBe(400)
      expect(nothingToRedo.json<ProblemJson>().error).toMatchObject({
        code: 'REQUEST_INVALID',
        details: { reason: 'nothing to redo' }
      })

      const otherOperations = await ctx.app.inject({
        method: 'GET',
        url: `/api/v1/live2d-documents/${seed.documentIds.layers}/operations`,
        headers: ctx.auth
      })
      expect(otherOperations.statusCode).toBe(200)
      expect(otherOperations.json<{ items: HttpOperation[] }>().items).toEqual([])
    } finally {
      await ctx.close()
    }
  })

  it('answers every document route with a controlled not-found for bad ids', async () => {
    const { ctx } = await fixture()
    try {
      const malformed = 'l2ddoc_' + 'A'.repeat(70)
      const malformedResponse = await ctx.app.inject({
        method: 'GET',
        url: `/api/v1/live2d-documents/${malformed}`,
        headers: ctx.auth
      })
      expect(malformedResponse.statusCode).toBe(404)
      const malformedBody = malformedResponse.json<ProblemJson>().error
      expect(malformedBody).toMatchObject({
        code: 'RESOURCE_NOT_FOUND',
        details: { resource: 'live2dDocument' }
      })
      expect(JSON.stringify(malformedBody)).not.toContain(malformed)

      const missingId = newId('live2dDocument')
      const requests: Array<{
        method: 'GET' | 'PATCH' | 'POST'
        url: string
        payload?: Record<string, unknown>
      }> = [
        { method: 'GET', url: `/api/v1/live2d-documents/${missingId}` },
        { method: 'PATCH', url: `/api/v1/live2d-documents/${missingId}`, payload: { state: {} } },
        { method: 'POST', url: `/api/v1/live2d-documents/${missingId}/undo` },
        { method: 'POST', url: `/api/v1/live2d-documents/${missingId}/redo` },
        { method: 'GET', url: `/api/v1/live2d-documents/${missingId}/operations` }
      ]
      for (const request of requests) {
        const response = await ctx.app.inject({
          method: request.method,
          url: request.url,
          headers: { ...ctx.auth, 'if-match': '"1"' },
          ...(request.payload === undefined ? {} : { payload: request.payload })
        })
        expect(response.statusCode).toBe(404)
        expect(response.json<ProblemJson>().error).toMatchObject({
          code: 'RESOURCE_NOT_FOUND',
          details: { resource: 'live2dDocument' }
        })
      }
    } finally {
      await ctx.close()
    }
  })
})

describe('live2d preparation main art history', () => {
  it('keeps the board main art state and hashes consistent through undo and redo', async () => {
    const { ctx, seed } = await fixture()
    try {
      const initial = documentOf(ctx, seed.documentIds.preparation)
      const first = ctx.services.live2dDocuments.patch(
        initial.id,
        { state: { boardArtAssetId: 'asset_a' } },
        initial.rowVersion,
        IDS
      )
      const second = ctx.services.live2dDocuments.patch(
        initial.id,
        { state: { boardArtAssetId: 'asset_b' } },
        first.rowVersion,
        IDS
      )
      const undone = ctx.services.live2dDocuments.undo(initial.id, second.rowVersion, IDS)
      expect(undone.state).toEqual({ boardArtAssetId: 'asset_a' })
      expect(undone.contentHash).toBe(hashLive2DDocumentState({ boardArtAssetId: 'asset_a' }))
      const redone = ctx.services.live2dDocuments.redo(initial.id, undone.rowVersion, IDS)
      expect(redone.state).toEqual({ boardArtAssetId: 'asset_b' })
      expect(redone.contentHash).toBe(hashLive2DDocumentState({ boardArtAssetId: 'asset_b' }))
    } finally {
      await ctx.close()
    }
  })
})

describe('live2d document conversion integration', () => {
  it('repairs legacy dependency-only rig rows through the one-time conversion without changing row version', async () => {
    const { ctx, seed } = await fixture()
    try {
      const legacyState = { needsRebind: true, sourceLayerContentHash: hashLive2DDocumentState({}) }
      ctx.db
        .prepare(
          `update live2d_documents
           set state_json = ?, content_hash = ?, row_version = 7
           where id = ?`
        )
        .run(JSON.stringify(legacyState), hashLive2DDocumentState(legacyState), seed.documentIds.rig)

      const preflight = preflightLive2DDocumentConversion(ctx.db, { dataDir: ctx.dataDir })
      expect(preflight.rigDocuments).toBe(1)
      const report = applyLive2DDocumentConversion(ctx.db, {
        dataDir: ctx.dataDir,
        assets: ctx.services.assets
      })
      expect(report).toMatchObject({ ...preflight, mode: 'apply' })
      expect(documentOf(ctx, seed.documentIds.rig)).toMatchObject({
        state: { ...createLive2DRigDocumentState(), sourceLayerContentHash: null },
        rowVersion: 7
      })
      // 深链仍可按原文档 id 与行版本读取，重复启动不改变行。
      const rowAfter = ctx.db.prepare('select * from live2d_documents where id = ?').get(seed.documentIds.rig)
      const linked = await ctx.app.inject({
        method: 'GET',
        url: `/api/v1/live2d-documents/${seed.documentIds.rig}`,
        headers: ctx.auth
      })
      expect(linked.statusCode).toBe(200)
      expect(linked.json<{ rowVersion: number }>().rowVersion).toBe(7)
      const second = applyLive2DDocumentConversion(ctx.db, {
        dataDir: ctx.dataDir,
        assets: ctx.services.assets
      })
      expect(second.rigDocuments).toBe(0)
      expect(ctx.db.prepare('select * from live2d_documents where id = ?').get(seed.documentIds.rig)).toEqual(
        rowAfter
      )
    } finally {
      await ctx.close()
    }
  })
})
