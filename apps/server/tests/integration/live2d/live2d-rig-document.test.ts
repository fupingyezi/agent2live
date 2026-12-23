import { describe, expect, it } from 'vitest'
import {
  LIVE2D_LAYER_DOCUMENT_SCHEMA,
  LIVE2D_RIG_DOCUMENT_SCHEMA,
  type Live2DLayerDocumentItem,
  type Live2DLayerDocumentState,
  type Live2DRigDocumentState
} from '@agent2live/contracts'
import type { AppError } from '../../../src/platform/errors'
import {
  assertVersionRigReadyForBuild,
  markVersionRigBound,
  readVersionRigDocument,
  validateVersionRigDocument
} from '../../../src/domains/live2d/rig/rig-document'
import type { RequestIds } from '../../../src/platform/services/request-ids'
import { createTestApp, type TestApp } from '../../helpers/app'
import { seedLive2DM0, type Live2DM0Seed } from '../../helpers/seed-live2d-m0'

const IDS: RequestIds = { requestId: 'live2d-rig-document-test', traceId: 'live2d-rig-document-test' }

const LAYER_ITEMS: Live2DLayerDocumentItem[] = [
  layerItem('layer_body', 'body', 'body', [0, 0, 320, 480]),
  layerItem('layer_face', 'face', 'face', [40, 40, 280, 300]),
  layerItem('layer_eyes', 'eyes', 'eyes', [80, 120, 240, 170]),
  layerItem('layer_mouth', 'mouth', 'mouth', [130, 200, 190, 230])
]

function layerItem(
  id: string,
  name: string,
  role: Live2DLayerDocumentItem['role'],
  bbox: [number, number, number, number]
): Live2DLayerDocumentItem {
  return {
    id,
    name,
    role,
    bbox,
    visible: true,
    opacity: 1,
    blendMode: 'normal',
    previewAssetId: `ast_preview_${id}`,
    locked: false
  }
}

function layerDocument(): Live2DLayerDocumentState {
  return {
    schema: LIVE2D_LAYER_DOCUMENT_SCHEMA,
    sourceKind: 'psd_import',
    width: 320,
    height: 480,
    bindingReadyPsdAssetId: 'psd_binding_ready',
    previewSpace: 'document',
    layerStates: [],
    items: LAYER_ITEMS,
    validation: { passed: true, blockers: [], warnings: [] }
  }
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

function patchLayerDocument(
  ctx: TestApp,
  seed: Live2DM0Seed,
  state: Live2DLayerDocumentState = layerDocument()
): ReturnType<TestApp['services']['live2dDocuments']['patch']> {
  const current = ctx.services.live2dDocuments.get(seed.documentIds.layers)
  return ctx.services.live2dDocuments.patch(
    seed.documentIds.layers,
    { state: state as unknown as Record<string, unknown> },
    current.rowVersion,
    IDS
  )
}

function patchRigDocument(
  ctx: TestApp,
  seed: Live2DM0Seed,
  state: Live2DRigDocumentState
): ReturnType<TestApp['services']['live2dDocuments']['patch']> {
  const current = ctx.services.live2dDocuments.get(seed.documentIds.rig)
  return ctx.services.live2dDocuments.patch(
    seed.documentIds.rig,
    { state: state as unknown as Record<string, unknown> },
    current.rowVersion,
    IDS
  )
}

describe('live2d rig document dependencies', () => {
  it('starts a new version with an unbound rig document', async () => {
    const { ctx, seed } = await fixture()
    try {
      const view = readVersionRigDocument(ctx.services.live2dDocuments, seed.live2dProjectVersionId)
      expect(view.rigDocument.id).toBe(seed.documentIds.rig)
      expect(view.state).toMatchObject({
        schema: LIVE2D_RIG_DOCUMENT_SCHEMA,
        sourceLayerContentHash: null,
        needsRebind: true,
        parameters: [],
        parts: [],
        deformers: [],
        physics: null
      })
      expect(view.layerItems).toBeNull()

      const error = thrownError(() =>
        assertVersionRigReadyForBuild(ctx.services.live2dDocuments, seed.live2dProjectVersionId)
      )
      expect(error.code).toBe('REQUEST_INVALID')
      expect(error.details).toEqual({ reason: 'rig document has no layer binding' })
    } finally {
      await ctx.close()
    }
  })

  it('marks the rig bound to the current layer content hash', async () => {
    const { ctx, seed } = await fixture()
    try {
      const layers = patchLayerDocument(ctx, seed)
      const invalidated = readVersionRigDocument(ctx.services.live2dDocuments, seed.live2dProjectVersionId)
      expect(invalidated.state).toMatchObject({
        schema: LIVE2D_RIG_DOCUMENT_SCHEMA,
        needsRebind: true,
        sourceLayerContentHash: null
      })
      expect(invalidated.layerItems?.map((item) => item.id)).toEqual(LAYER_ITEMS.map((item) => item.id))

      patchRigDocument(ctx, seed, {
        ...invalidated.state,
        parameters: [{ id: 'ParamAngleX', min: -30, max: 30, defaultValue: 0 }],
        parts: [{ id: 'part_face', layerIds: ['layer_face', 'layer_eyes'], parentId: null }]
      })

      const bound = markVersionRigBound(ctx.services.live2dDocuments, seed.live2dProjectVersionId, IDS)
      expect(bound.state).toMatchObject({
        needsRebind: false,
        sourceLayerContentHash: layers.contentHash,
        validation: { passed: true, blockers: [] }
      })

      const readiness = assertVersionRigReadyForBuild(
        ctx.services.live2dDocuments,
        seed.live2dProjectVersionId
      )
      expect(readiness).toEqual({
        projectVersionId: seed.live2dProjectVersionId,
        rigDocumentId: bound.id,
        rigContentHash: bound.contentHash,
        layerContentHash: layers.contentHash,
        state: bound.state
      })
    } finally {
      await ctx.close()
    }
  })

  it('marks the binding stale when the layer document changes', async () => {
    const { ctx, seed } = await fixture()
    try {
      const layers = patchLayerDocument(ctx, seed)
      markVersionRigBound(ctx.services.live2dDocuments, seed.live2dProjectVersionId, IDS)

      const current = layerDocument()
      const changed = patchLayerDocument(ctx, seed, {
        ...current,
        items: current.items.map((item) => (item.id === 'layer_face' ? { ...item, visible: false } : item))
      })
      expect(changed.contentHash).not.toBe(layers.contentHash)

      const stale = readVersionRigDocument(ctx.services.live2dDocuments, seed.live2dProjectVersionId)
      expect(stale.state).toMatchObject({
        needsRebind: true,
        sourceLayerContentHash: layers.contentHash
      })

      const error = thrownError(() =>
        assertVersionRigReadyForBuild(ctx.services.live2dDocuments, seed.live2dProjectVersionId)
      )
      expect(error.code).toBe('LIVE2D_RIG_REBIND_REQUIRED')
      expect(error.details).toEqual({
        projectVersionId: seed.live2dProjectVersionId,
        layerContentHash: changed.contentHash,
        rigLayerContentHash: layers.contentHash
      })

      markVersionRigBound(ctx.services.live2dDocuments, seed.live2dProjectVersionId, IDS)
      expect(() =>
        assertVersionRigReadyForBuild(ctx.services.live2dDocuments, seed.live2dProjectVersionId)
      ).not.toThrow()
    } finally {
      await ctx.close()
    }
  })

  it('rejects a dynamic PATCH that clears needsRebind without the current layer hash', async () => {
    const { ctx, seed } = await fixture()
    try {
      const layers = patchLayerDocument(ctx, seed)
      const view = readVersionRigDocument(ctx.services.live2dDocuments, seed.live2dProjectVersionId)
      const otherHash = '0'.repeat(64)
      const stale = thrownError(() =>
        patchRigDocument(ctx, seed, {
          ...view.state,
          needsRebind: false,
          sourceLayerContentHash: otherHash
        })
      )
      expect(stale.code).toBe('REQUEST_INVALID')
      expect(stale.details).toEqual({ reason: 'rig document is not bound to the current layer content' })

      const unbound = thrownError(() =>
        patchRigDocument(ctx, seed, {
          ...view.state,
          needsRebind: false,
          sourceLayerContentHash: null
        })
      )
      expect(unbound.code).toBe('REQUEST_INVALID')

      const bound = patchRigDocument(ctx, seed, {
        ...view.state,
        needsRebind: false,
        sourceLayerContentHash: layers.contentHash
      })
      expect(bound.state.needsRebind).toBe(false)
    } finally {
      await ctx.close()
    }
  })

  it('rejects parts that reference layers outside the layer document on PATCH', async () => {
    const { ctx, seed } = await fixture()
    try {
      const layers = patchLayerDocument(ctx, seed)
      const view = readVersionRigDocument(ctx.services.live2dDocuments, seed.live2dProjectVersionId)
      const error = thrownError(() =>
        patchRigDocument(ctx, seed, {
          ...view.state,
          needsRebind: false,
          sourceLayerContentHash: layers.contentHash,
          parts: [
            { id: 'part_face', layerIds: ['layer_face'], parentId: null },
            { id: 'part_ghost', layerIds: ['layer_missing'], parentId: 'part_face' }
          ]
        })
      )
      expect(error.code).toBe('REQUEST_INVALID')
      expect(error.details).toEqual({ reason: 'rig document validation failed' })

      // 旧数据可能绕过了写入校验：读取与构建仍按当前图层重新判定，而不是信任持久化结论。
      ctx.db.prepare('update live2d_documents set state_json = ? where id = ?').run(
        JSON.stringify({
          ...view.state,
          needsRebind: false,
          sourceLayerContentHash: layers.contentHash,
          parts: [
            { id: 'part_face', layerIds: ['layer_face'], parentId: null },
            { id: 'part_ghost', layerIds: ['layer_missing'], parentId: 'part_face' }
          ]
        }),
        seed.documentIds.rig
      )
      const validation = validateVersionRigDocument(ctx.services.live2dDocuments, seed.live2dProjectVersionId)
      expect(validation.passed).toBe(false)
      expect(validation.blockers.join(' ')).toMatch(
        /rig part references unknown layer: part_ghost\/layer_missing/
      )
      const readiness = thrownError(() =>
        assertVersionRigReadyForBuild(ctx.services.live2dDocuments, seed.live2dProjectVersionId)
      )
      expect(readiness.code).toBe('REQUEST_INVALID')
      expect(readiness.details).toEqual({ reason: 'rig document validation failed' })
    } finally {
      await ctx.close()
    }
  })

  it('rejects malformed rig state on PATCH and still reports malformed stored state', async () => {
    const { ctx, seed } = await fixture()
    try {
      patchLayerDocument(ctx, seed)
      const current = ctx.services.live2dDocuments.get(seed.documentIds.rig)
      const error = thrownError(() =>
        ctx.services.live2dDocuments.patch(
          seed.documentIds.rig,
          { state: { schema: LIVE2D_RIG_DOCUMENT_SCHEMA } },
          current.rowVersion,
          IDS
        )
      )
      expect(error.code).toBe('REQUEST_INVALID')
      expect(error.details).toEqual({ reason: 'rig document state is invalid' })

      // 兼容旧数据：读取端不能把缺字段的状态猜成已绑定。
      ctx.db
        .prepare('update live2d_documents set state_json = ? where id = ?')
        .run(JSON.stringify({ schema: LIVE2D_RIG_DOCUMENT_SCHEMA }), seed.documentIds.rig)
      const readError = thrownError(() =>
        readVersionRigDocument(ctx.services.live2dDocuments, seed.live2dProjectVersionId)
      )
      expect(readError.code).toBe('SYS_INTERNAL')
      expect(readError.details).toEqual({ reason: 'rig document state is malformed' })
    } finally {
      await ctx.close()
    }
  })
})
