import { describe, expect, it } from 'vitest'
import { newId, type Live2DDocumentKind } from '@agent2live/contracts'
import { createLive2DHostDomain, LIVE2D_DOCUMENT_AGENT_SCOPE } from '../src/live2d/agent-domain'
import type { RequestIds } from '../src/services/request-ids'
import { createTestApp, type TestApp } from './helpers/app'
import { seedLive2DM0, type Live2DM0Seed } from './helpers/seed-live2d-m0'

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

describe('live2d agent domain', () => {
  it('resolves the three version documents with the current document base hash', async () => {
    const { ctx, seed } = await fixture()
    try {
      const documents = ctx.services.live2dDocuments
      const domain = createLive2DHostDomain({ documents })
      expect(domain.scopeKind).toBe(LIVE2D_DOCUMENT_AGENT_SCOPE)
      expect(domain.definitions).toEqual([])
      expect(domain.tools).toEqual([])

      const preparation = documents.get(seed.documentIds.preparation)
      const resolved = await domain.resolveSnapshot(preparation.id, {
        documentId: preparation.id,
        documentKind: preparation.kind,
        projectVersionId: seed.live2dProjectVersionId
      })

      expect(resolved.baseHashes).toEqual({ [LIVE2D_DOCUMENT_AGENT_SCOPE]: preparation.contentHash })
      const snapshot = snapshotOf(resolved)
      expect(snapshot).toMatchObject({
        schemaVersion: 'live2d-document-snapshot/1',
        projectVersionId: seed.live2dProjectVersionId,
        documentId: preparation.id,
        documentKind: 'preparation'
      })
      expect(Object.keys(snapshot.documents).sort()).toEqual([...DOCUMENT_KINDS].sort())
      for (const kind of DOCUMENT_KINDS) {
        const expected = documents.get(seed.documentIds[kind])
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

      await expect(domain.resolveSnapshot(seed.documentIds.layers, valid)).rejects.toThrow(/documentId/)
      await expect(
        domain.resolveSnapshot(preparation.id, { ...valid, documentId: seed.documentIds.layers })
      ).rejects.toThrow(/documentId/)
      await expect(
        domain.resolveSnapshot(preparation.id, {
          ...valid,
          projectVersionId: newId('live2dProjectVersion')
        })
      ).rejects.toThrow(/projectVersionId/)
      await expect(
        domain.resolveSnapshot(preparation.id, { ...valid, documentKind: 'layers' })
      ).rejects.toThrow(/documentKind/)
      await expect(
        domain.resolveSnapshot(preparation.id, { ...valid, documentKind: 'unknown' })
      ).rejects.toThrow(/documentKind/)
      await expect(
        domain.resolveSnapshot(preparation.id, {
          documentId: preparation.id,
          projectVersionId: seed.live2dProjectVersionId
        })
      ).rejects.toThrow(/documentKind/)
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
      const patchedLayers = documents.patch(layers.id, { state: { layers: [] } }, layers.rowVersion, IDS)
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
