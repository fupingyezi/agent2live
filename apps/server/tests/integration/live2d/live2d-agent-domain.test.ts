import { describe, expect, it } from 'vitest'
import { newId, type Live2DDocumentKind } from '@agent2live/contracts'
import {
  LIVE2D_LAYERS_DECOMPOSE_ID,
  LIVE2D_LAYERS_IMPORT_PSD_ID
} from '../../../src/domains/live2d/layers/agent-definitions'
import {
  LIVE2D_PREPARATION_AUDIT_MODEL_ID,
  LIVE2D_PREPARATION_AUDIT_SCRIPT_ID,
  LIVE2D_PREPARATION_PLAN_ID,
  LIVE2D_PREPARATION_READY_ART_ID
} from '../../../src/domains/live2d/preparation/agent-definitions'
import {
  LIVE2D_RIG_ANALYZE_ID,
  LIVE2D_RIG_EDIT_ID,
  LIVE2D_RIG_OPTIMIZE_ID,
  LIVE2D_RIG_VERIFY_ID
} from '../../../src/domains/live2d/rig/agent-definitions'
import { createLive2DHostDomain, LIVE2D_DOCUMENT_AGENT_SCOPE } from '../../../src/domains/live2d/agent-domain'
import type { RequestIds } from '../../../src/platform/services/request-ids'
import { createTestApp, type TestApp } from '../../helpers/app'
import { validLayerDocumentState } from '../../helpers/layer-document-state'
import { seedLive2DM0, type Live2DM0Seed } from '../../helpers/seed-live2d-m0'

const IDS: RequestIds = { requestId: 'live2d-agent-domain-test', traceId: 'live2d-agent-domain-test' }

interface SnapshotDocument {
  id: string
  kind: Live2DDocumentKind
  contentHash: string
  state: Record<string, unknown>
}

interface Live2DDocumentSnapshot {
  schemaVersion: string
  projectVersionId: string
  documentId: string
  documentKind: Live2DDocumentKind
  documents: Record<Live2DDocumentKind, SnapshotDocument>
}

const DOCUMENT_KINDS: readonly Live2DDocumentKind[] = ['preparation', 'layers', 'rig']

async function fixture(): Promise<{ ctx: TestApp; seed: Live2DM0Seed }> {
  const ctx = await createTestApp()
  const seed = await seedLive2DM0(ctx)
  return { ctx, seed }
}

function snapshotOf(resolved: { snapshot: unknown }): Live2DDocumentSnapshot {
  return resolved.snapshot as Live2DDocumentSnapshot
}

async function expectInvalidSnapshot(promise: Promise<unknown>, pattern: RegExp): Promise<void> {
  await expect(promise).rejects.toMatchObject({
    name: 'AppError',
    code: 'REQUEST_INVALID',
    details: { reason: expect.stringMatching(pattern) }
  })
}

async function rejectionDetails(
  promise: Promise<unknown>
): Promise<{ code: string; details: Record<string, unknown> }> {
  try {
    await promise
  } catch (error) {
    return error as { code: string; details: Record<string, unknown> }
  }
  throw new Error('expected the call to reject')
}

describe('live2d agent domain', () => {
  it('resolves the three version documents with the current document base hash', async () => {
    const { ctx, seed } = await fixture()
    try {
      const domain = createLive2DHostDomain({ documents: ctx.services.live2dDocuments })
      expect(domain.scopeKind).toBe(LIVE2D_DOCUMENT_AGENT_SCOPE)
      expect(domain.definitions.map((definition) => definition.id)).toEqual([
        LIVE2D_PREPARATION_AUDIT_SCRIPT_ID,
        LIVE2D_PREPARATION_AUDIT_MODEL_ID,
        LIVE2D_PREPARATION_PLAN_ID,
        LIVE2D_PREPARATION_READY_ART_ID,
        'live2d.preparation.board_prompt',
        'live2d.preparation.board_generate',
        LIVE2D_LAYERS_IMPORT_PSD_ID,
        LIVE2D_LAYERS_DECOMPOSE_ID,
        'live2d.layers.optimize',
        'live2d.layers.analyze',
        'live2d.layers.occlusion',
        'live2d.layers.script',
        'live2d.layers.verify',
        LIVE2D_RIG_OPTIMIZE_ID,
        LIVE2D_RIG_ANALYZE_ID,
        LIVE2D_RIG_EDIT_ID,
        LIVE2D_RIG_VERIFY_ID
      ])
      expect(domain.tools).toEqual([])

      const preparation = ctx.services.live2dDocuments.get(seed.documentIds.preparation)
      const resolved = await domain.resolveSnapshot(preparation.id, {
        documentId: preparation.id,
        documentKind: preparation.kind,
        projectVersionId: seed.live2dProjectVersionId,
        subjectAssetId: 'ast_run_subject'
      })

      expect(resolved.baseHashes).toEqual({ [LIVE2D_DOCUMENT_AGENT_SCOPE]: preparation.contentHash })
      const snapshot = snapshotOf(resolved)
      expect(snapshot).toMatchObject({
        schemaVersion: 'live2d-document-snapshot/1',
        projectVersionId: seed.live2dProjectVersionId,
        documentId: preparation.id,
        documentKind: 'preparation',
        subjectAssetId: 'ast_run_subject'
      })
      expect(Object.keys(snapshot.documents).sort()).toEqual([...DOCUMENT_KINDS].sort())
      for (const kind of DOCUMENT_KINDS) {
        const expected = ctx.services.live2dDocuments.get(seed.documentIds[kind])
        expect(snapshot.documents[kind]).toMatchObject({
          id: expected.id,
          kind,
          state: expected.state,
          contentHash: expected.contentHash
        })
      }
    } finally {
      await ctx.close()
    }
  })

  it('freezes parent task keys for child dispatch and rejects overwrites', async () => {
    const { ctx, seed } = await fixture()
    try {
      const domain = createLive2DHostDomain({ documents: ctx.services.live2dDocuments })
      expect(domain.freezeChildContext).toBeDefined()
      const parentContext = {
        projectVersionId: seed.live2dProjectVersionId,
        documentId: seed.documentIds.layers,
        documentKind: 'layers',
        intent: '修正边缘',
        targetLayerIds: ['l_face'],
        baseRowVersion: 2,
        baseContentHash: 'a'.repeat(64)
      }
      const frozen = domain.freezeChildContext!(parentContext, {
        task: '核对选区',
        label: 'visual analyst'
      })
      expect(frozen).toMatchObject({
        intent: '修正边缘',
        baseContentHash: 'a'.repeat(64),
        task: '核对选区',
        label: 'visual analyst'
      })
      expect(() =>
        domain.freezeChildContext!(parentContext, { ...parentContext, baseContentHash: 'b'.repeat(64) })
      ).toThrow(expect.objectContaining({ code: 'AGENT_PIPELINE_CONTEXT_MISMATCH' }))
    } finally {
      await ctx.close()
    }
  })

  it('rejects snapshot contexts naming another document, version or kind', async () => {
    const { ctx, seed } = await fixture()
    try {
      const documents = ctx.services.live2dDocuments
      const domain = createLive2DHostDomain({ documents })
      const preparation = documents.get(seed.documentIds.preparation)
      const valid = {
        documentId: preparation.id,
        documentKind: preparation.kind,
        projectVersionId: seed.live2dProjectVersionId
      }

      await expectInvalidSnapshot(domain.resolveSnapshot(seed.documentIds.layers, valid), /documentId/)
      await expectInvalidSnapshot(
        domain.resolveSnapshot(preparation.id, { ...valid, documentId: seed.documentIds.layers }),
        /documentId/
      )
      await expectInvalidSnapshot(
        domain.resolveSnapshot(preparation.id, {
          ...valid,
          projectVersionId: newId('live2dProjectVersion')
        }),
        /projectVersionId/
      )
      await expectInvalidSnapshot(
        domain.resolveSnapshot(preparation.id, { ...valid, documentKind: 'layers' }),
        /documentKind/
      )
      await expectInvalidSnapshot(
        domain.resolveSnapshot(preparation.id, { ...valid, documentKind: 'unknown' }),
        /documentKind/
      )
      await expectInvalidSnapshot(
        domain.resolveSnapshot(preparation.id, {
          documentId: preparation.id,
          projectVersionId: seed.live2dProjectVersionId
        }),
        /documentKind/
      )
      await expectInvalidSnapshot(
        domain.resolveSnapshot(preparation.id, { ...valid, subjectAssetId: '' }),
        /subjectAssetId/
      )
      await expectInvalidSnapshot(
        domain.resolveSnapshot(preparation.id, { ...valid, subjectAssetId: 42 }),
        /subjectAssetId/
      )

      const longReason = await rejectionDetails(
        domain.resolveSnapshot(preparation.id, {
          documentId: 'x'.repeat(500),
          documentKind: 'preparation',
          projectVersionId: seed.live2dProjectVersionId
        })
      )
      expect(longReason.code).toBe('REQUEST_INVALID')
      expect((longReason.details.reason as string).length).toBeLessThanOrEqual(200)
    } finally {
      await ctx.close()
    }
  })

  it('reports changed and removed documents during base verification', async () => {
    const { ctx, seed } = await fixture()
    try {
      const documents = ctx.services.live2dDocuments
      const domain = createLive2DHostDomain({ documents })
      const preparation = documents.get(seed.documentIds.preparation)
      const layers = documents.get(seed.documentIds.layers)

      expect(await domain.verifyBase(preparation.id, { live2dDocument: preparation.contentHash })).toEqual([])

      const patchedPreparation = documents.patch(
        preparation.id,
        { state: { revision: 2 } },
        preparation.rowVersion,
        IDS
      )
      expect(await domain.verifyBase(preparation.id, { live2dDocument: preparation.contentHash })).toEqual([
        preparation.id
      ])
      expect(
        await domain.verifyBase(preparation.id, { live2dDocument: patchedPreparation.contentHash })
      ).toEqual([])

      const base = { live2dDocument: patchedPreparation.contentHash, [layers.id]: layers.contentHash }
      expect(await domain.verifyBase(preparation.id, base)).toEqual([])
      const patchedLayers = documents.patch(
        layers.id,
        { state: validLayerDocumentState() },
        layers.rowVersion,
        IDS
      )
      expect(await domain.verifyBase(preparation.id, base)).toEqual([layers.id])
      expect(
        await domain.verifyBase(preparation.id, {
          live2dDocument: patchedPreparation.contentHash,
          [layers.id]: patchedLayers.contentHash
        })
      ).toEqual([])

      const missing = newId('live2dDocument')
      expect(await domain.verifyBase(missing, { live2dDocument: 'a'.repeat(64) })).toEqual([missing])
      expect(
        await domain.verifyBase(preparation.id, {
          live2dDocument: patchedPreparation.contentHash,
          [missing]: 'b'.repeat(64)
        })
      ).toEqual([missing])

      // 未识别的基底键不是文档 id，必须报告为变更，不能静默忽略。
      expect(
        await domain.verifyBase(preparation.id, {
          live2dDocument: patchedPreparation.contentHash,
          futureBaseKey: 'c'.repeat(64)
        })
      ).toEqual(['futureBaseKey'])
    } finally {
      await ctx.close()
    }
  })

  it('returns a deep copy that cannot mutate stored document state', async () => {
    const { ctx, seed } = await fixture()
    try {
      const documents = ctx.services.live2dDocuments
      const domain = createLive2DHostDomain({ documents })
      const preparation = documents.get(seed.documentIds.preparation)
      const resolved = await domain.resolveSnapshot(preparation.id, {
        documentId: preparation.id,
        documentKind: preparation.kind,
        projectVersionId: seed.live2dProjectVersionId
      })

      const snapshot = snapshotOf(resolved)
      snapshot.documents.preparation.state.injected = true
      snapshot.documents.preparation.contentHash = 'tampered'
      snapshot.documents.layers.state.mutated = true

      expect(documents.get(preparation.id)).toEqual(preparation)
      expect(documents.get(seed.documentIds.layers).state).toEqual({})
    } finally {
      await ctx.close()
    }
  })
})
