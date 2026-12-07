import { describe, expect, it } from 'vitest'
import { hashCanonical, newId } from '@agent2live/contracts'
import { AppError } from '../../../src/platform/errors'
import { Live2DBuildService } from '../../../src/domains/live2d/builds'
import type { RequestIds } from '../../../src/platform/services/request-ids'
import { createTestApp, type TestApp } from '../../helpers/app'
import { png } from '../../helpers/files'
import { validLayerDocumentState } from '../../helpers/layer-document-state'
import { seedLive2DM0, type Live2DM0Seed } from '../../helpers/seed-live2d-m0'

const IDS: RequestIds = { requestId: 'live2d-builds-test', traceId: 'live2d-builds-test' }

const CANVAS_TRANSFORM = { scale: 1.25, offsetX: 12, offsetY: -4, rotationDeg: 0 }

const BINDER_VERSION = 'binder-0.1.0'

interface FreezeInput {
  bindingReadyPsdAssetId: string
  canvasTransform: Record<string, unknown>
  binderVersion: string
  jobId: string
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

function insertSucceededJob(ctx: TestApp): string {
  const jobId = newId('job')
  const now = ctx.clock.now()
  ctx.db
    .prepare(
      `insert into jobs
       (id, type, status, payload_json, payload_hash, attempts, max_attempts, side_effect, created_at, updated_at)
       values (?, 'live2d.build', 'succeeded', '{}', ?, 1, 1, 'idempotent', ?, ?)`
    )
    .run(jobId, hashCanonical({ job: jobId }), now, now)
  return jobId
}

/** 构建输入必须来自 PSD 资产表；用内容寻址的假 PSD 字节登记一行即可。 */
async function ingestPsdAsset(
  ctx: TestApp,
  color: { r: number; g: number; b: number } = { r: 90, g: 110, b: 130 }
): Promise<string> {
  const blob = ctx.services.blobs.put(await png(64, 64, color))
  const id = newId('live2dPsdAsset')
  const metadata = {
    schemaVersion: 'live2d-psd-import/1',
    originalName: 'binding-ready.psd',
    layers: [
      {
        id: 'face',
        name: 'face',
        visible: true,
        opacity: 1,
        blendMode: 'normal',
        left: 0,
        top: 0,
        right: 64,
        bottom: 64
      }
    ]
  }
  ctx.db
    .prepare(
      `insert into live2d_psd_assets
       (id, sha256, byte_size, storage_key, width, height, layer_count, metadata_json, created_at)
       values (?, ?, ?, ?, 64, 64, 1, ?, ?)`
    )
    .run(id, blob.sha256, blob.byteSize, blob.storageKey, JSON.stringify(metadata), ctx.clock.now())
  return id
}

interface BuildFixture {
  ctx: TestApp
  seed: Live2DM0Seed
  jobId: string
  assetId: string
  layers: ReturnType<TestApp['services']['live2dDocuments']['get']>
  rig: ReturnType<TestApp['services']['live2dDocuments']['get']>
  preparation: ReturnType<TestApp['services']['live2dDocuments']['get']>
}

/** 先改图层再写绑定依赖 hash，得到一份可直接构建的状态。 */
async function readyFixture(): Promise<BuildFixture> {
  const { ctx, seed } = await fixture()
  const assetId = await ingestPsdAsset(ctx)
  const layers = ctx.services.live2dDocuments.patch(
    seed.documentIds.layers,
    { state: validLayerDocumentState({ bindingReadyPsdAssetId: assetId }) },
    ctx.services.live2dDocuments.get(seed.documentIds.layers).rowVersion,
    IDS
  )
  const rigBefore = ctx.services.live2dDocuments.get(seed.documentIds.rig)
  const rig = ctx.services.live2dDocuments.patch(
    rigBefore.id,
    {
      state: {
        schema: 'live2d-rig-document/1',
        sourceLayerContentHash: layers.contentHash,
        needsRebind: false,
        binderStateAssetId: null,
        parameters: [{ id: 'ParamAngleX', min: -30, max: 30, defaultValue: 0 }],
        parts: [],
        deformers: [],
        physics: null,
        validation: { passed: true, blockers: [], warnings: [] }
      }
    },
    rigBefore.rowVersion,
    IDS
  )
  const preparation = ctx.services.live2dDocuments.get(seed.documentIds.preparation)
  return {
    ctx,
    seed,
    jobId: insertSucceededJob(ctx),
    assetId,
    layers,
    rig,
    preparation
  }
}

function freezeInput(fixture: BuildFixture): FreezeInput {
  return {
    bindingReadyPsdAssetId: fixture.assetId,
    canvasTransform: { ...CANVAS_TRANSFORM },
    binderVersion: BINDER_VERSION,
    jobId: fixture.jobId
  }
}

describe('live2d build service', () => {
  it('freezes document states and inputs into a queued binder build', async () => {
    const fixture = await readyFixture()
    const { ctx, seed } = fixture
    try {
      const createdAt = ctx.clock.now()
      const created = ctx.services.live2dBuilds.freeze(seed.live2dProjectVersionId, freezeInput(fixture), IDS)
      expect(created).toEqual({
        id: created.id,
        live2dProjectVersionId: seed.live2dProjectVersionId,
        sourceKind: 'binder',
        bindingReadyPsdAssetId: fixture.assetId,
        preparationDocumentHash: fixture.preparation.contentHash,
        layerState: fixture.layers.state,
        rigState: fixture.rig.state,
        canvasTransform: CANVAS_TRANSFORM,
        inputManifest: {
          schemaVersion: 'live2d-build-input/1',
          sourceKind: 'binder',
          live2dProjectVersionId: seed.live2dProjectVersionId,
          sourceArtVersionId: seed.primaryArtVersionIds[1],
          preparationDocumentHash: fixture.preparation.contentHash,
          layerContentHash: fixture.layers.contentHash,
          rigContentHash: fixture.rig.contentHash,
          bindingReadyPsdAssetId: fixture.assetId,
          canvasTransform: CANVAS_TRANSFORM,
          binderVersion: BINDER_VERSION,
          jobId: fixture.jobId
        },
        inputHash: hashCanonical({
          schemaVersion: 'live2d-build-input/1',
          sourceKind: 'binder',
          live2dProjectVersionId: seed.live2dProjectVersionId,
          sourceArtVersionId: seed.primaryArtVersionIds[1],
          preparationDocumentHash: fixture.preparation.contentHash,
          layerContentHash: fixture.layers.contentHash,
          rigContentHash: fixture.rig.contentHash,
          bindingReadyPsdAssetId: fixture.assetId,
          canvasTransform: CANVAS_TRANSFORM,
          binderVersion: BINDER_VERSION,
          jobId: fixture.jobId
        }),
        binderVersion: BINDER_VERSION,
        status: 'queued',
        stageValidation: {},
        jobId: fixture.jobId,
        rowVersion: 1,
        createdAt,
        finishedAt: null
      })

      const row = ctx.db
        .prepare(
          `select live2d_project_version_id, source_kind, binding_ready_psd_asset_id,
                  preparation_document_hash, input_hash, model_manifest_hash, status, job_id,
                  row_version, created_at, finished_at
           from model_builds where id = ?`
        )
        .get(created.id) as Record<string, unknown>
      expect(row).toMatchObject({
        live2d_project_version_id: seed.live2dProjectVersionId,
        source_kind: 'binder',
        binding_ready_psd_asset_id: fixture.assetId,
        preparation_document_hash: fixture.preparation.contentHash,
        input_hash: created.inputHash,
        model_manifest_hash: null,
        status: 'queued',
        job_id: fixture.jobId,
        row_version: 1,
        created_at: createdAt,
        finished_at: null
      })

      const audit = ctx.db
        .prepare(
          `select target_type, target_id, metadata_json from audit_events
           where action = 'model_build.created'`
        )
        .all() as Array<{ target_type: string; target_id: string; metadata_json: string }>
      expect(audit).toHaveLength(1)
      expect(audit[0]).toMatchObject({ target_type: 'model_build', target_id: created.id })
      const metadata = JSON.parse(audit[0]!.metadata_json) as Record<string, unknown>
      expect(metadata).toMatchObject({
        live2dProjectVersionId: seed.live2dProjectVersionId,
        sourceKind: 'binder',
        status: 'queued',
        jobId: fixture.jobId,
        inputHash: created.inputHash,
        preparationDocumentHash: fixture.preparation.contentHash,
        layerContentHash: fixture.layers.contentHash,
        rigContentHash: fixture.rig.contentHash
      })
      expect(audit[0]!.metadata_json).not.toContain('layers')
      expect(audit[0]!.metadata_json).not.toContain('parameters')

      const events = ctx.eventStore
        .listAfter(0)
        .filter((event) => event.type === 'live2d.model_build.created')
      expect(events).toHaveLength(1)
      expect(events[0]).toMatchObject({
        scopeKind: 'project',
        scopeId: seed.live2dProjectId
      })
      expect(events[0]?.payload).toMatchObject({
        buildId: created.id,
        status: 'queued',
        inputHash: created.inputHash
      })
    } finally {
      await ctx.close()
    }
  })

  it('keeps the frozen snapshot after later document edits', async () => {
    const fixture = await readyFixture()
    const { ctx, seed } = fixture
    try {
      const created = ctx.services.live2dBuilds.freeze(seed.live2dProjectVersionId, freezeInput(fixture), IDS)
      const frozen = ctx.services.live2dBuilds.get(created.id)
      expect(frozen).toEqual(created)

      ctx.clock.advance(10_000)
      const currentLayer = ctx.services.live2dDocuments.get(fixture.layers.id)
      const editedState = validLayerDocumentState({
        bindingReadyPsdAssetId: fixture.assetId,
        items: (validLayerDocumentState().items as Array<Record<string, unknown>>).map((item) =>
          item.id === 'l_face' ? { ...item, visible: false } : item
        )
      })
      ctx.services.live2dDocuments.patch(
        fixture.layers.id,
        { state: editedState },
        currentLayer.rowVersion,
        IDS
      )
      const currentPreparation = ctx.services.live2dDocuments.get(fixture.preparation.id)
      ctx.services.live2dDocuments.patch(
        fixture.preparation.id,
        { state: { acceptance: { passed: false } } },
        currentPreparation.rowVersion,
        IDS
      )

      expect(ctx.services.live2dBuilds.get(created.id)).toEqual({
        ...created,
        layerState: frozen.layerState,
        rigState: frozen.rigState,
        preparationDocumentHash: frozen.preparationDocumentHash,
        inputHash: frozen.inputHash
      })
      expect(ctx.services.live2dBuilds.get(created.id).layerState).not.toEqual(
        ctx.services.live2dDocuments.get(fixture.layers.id).state
      )
    } finally {
      await ctx.close()
    }
  })

  it('refuses to freeze while the rig is marked for rebinding', async () => {
    const { ctx, seed } = await fixture()
    try {
      const jobId = insertSucceededJob(ctx)
      const assetId = await ingestPsdAsset(ctx)
      const layers = ctx.services.live2dDocuments.patch(
        seed.documentIds.layers,
        { state: validLayerDocumentState({ bindingReadyPsdAssetId: assetId }) },
        ctx.services.live2dDocuments.get(seed.documentIds.layers).rowVersion,
        IDS
      )
      const error = thrownError(() =>
        ctx.services.live2dBuilds.freeze(
          seed.live2dProjectVersionId,
          {
            bindingReadyPsdAssetId: assetId,
            canvasTransform: { ...CANVAS_TRANSFORM },
            binderVersion: BINDER_VERSION,
            jobId
          },
          IDS
        )
      )
      expect(error.code).toBe('LIVE2D_RIG_REBIND_REQUIRED')
      expect(error.details).toEqual({
        projectVersionId: seed.live2dProjectVersionId,
        layerContentHash: layers.contentHash,
        rigLayerContentHash: layers.contentHash
      })
      expect(ctx.db.prepare('select count(*) as count from model_builds').get() as { count: number }).toEqual(
        { count: 0 }
      )
    } finally {
      await ctx.close()
    }
  })

  it('requires the rig document to record a layer binding', async () => {
    const { ctx, seed } = await fixture()
    try {
      const jobId = insertSucceededJob(ctx)
      const assetId = await ingestPsdAsset(ctx)
      const error = thrownError(() =>
        ctx.services.live2dBuilds.freeze(
          seed.live2dProjectVersionId,
          {
            bindingReadyPsdAssetId: assetId,
            canvasTransform: { ...CANVAS_TRANSFORM },
            binderVersion: BINDER_VERSION,
            jobId
          },
          IDS
        )
      )
      expect(error.code).toBe('REQUEST_INVALID')
      expect(error.details).toEqual({ reason: 'rig document has no layer binding' })
    } finally {
      await ctx.close()
    }
  })

  it('refuses a binding-ready PSD that differs from the layer document', async () => {
    const fixture = await readyFixture()
    const { ctx, seed } = fixture
    try {
      const layer = ctx.services.live2dDocuments.get(fixture.layers.id)
      const layerAssetId = await ingestPsdAsset(ctx, { r: 1, g: 2, b: 3 })
      expect(layerAssetId).not.toBe(fixture.assetId)
      const patchedLayer = ctx.services.live2dDocuments.patch(
        layer.id,
        { state: validLayerDocumentState({ bindingReadyPsdAssetId: layerAssetId }) },
        layer.rowVersion,
        IDS
      )
      // 重新绑定为新图层 hash，使唯一的不一致只剩 PSD 引用。
      const rig = ctx.services.live2dDocuments.get(fixture.rig.id)
      ctx.services.live2dDocuments.patch(
        rig.id,
        { state: { ...rig.state, needsRebind: false, sourceLayerContentHash: patchedLayer.contentHash } },
        rig.rowVersion,
        IDS
      )

      const error = thrownError(() =>
        ctx.services.live2dBuilds.freeze(seed.live2dProjectVersionId, freezeInput(fixture), IDS)
      )
      expect(error.code).toBe('REQUEST_INVALID')
      expect(error.details).toEqual({ reason: 'binding-ready PSD does not match layer document' })
      expect(ctx.db.prepare('select count(*) as count from model_builds').get()).toEqual({ count: 0 })
    } finally {
      await ctx.close()
    }
  })

  it('delegates PSD validation to an injected validator', async () => {
    const fixture = await readyFixture()
    const { ctx, seed } = fixture
    try {
      const seen: string[] = []
      const syntheticAssetId = newId('asset')
      const currentLayer = ctx.services.live2dDocuments.get(fixture.layers.id)
      const patchedLayer = ctx.services.live2dDocuments.patch(
        fixture.layers.id,
        { state: validLayerDocumentState({ bindingReadyPsdAssetId: syntheticAssetId }) },
        currentLayer.rowVersion,
        IDS
      )
      const currentRig = ctx.services.live2dDocuments.get(fixture.rig.id)
      ctx.services.live2dDocuments.patch(
        fixture.rig.id,
        {
          state: {
            ...currentRig.state,
            needsRebind: false,
            sourceLayerContentHash: patchedLayer.contentHash
          }
        },
        currentRig.rowVersion,
        IDS
      )
      const service = new Live2DBuildService({
        db: ctx.db,
        clock: ctx.clock,
        audit: ctx.services.audit,
        events: ctx.eventStore,
        validatePsdAsset: (assetId) => {
          seen.push(assetId)
        }
      })

      const created = service.freeze(
        seed.live2dProjectVersionId,
        { ...freezeInput(fixture), bindingReadyPsdAssetId: syntheticAssetId },
        IDS
      )
      expect(seen).toEqual([syntheticAssetId])
      expect(created.bindingReadyPsdAssetId).toBe(syntheticAssetId)
      expect(
        ctx.db.prepare('select count(*) as count from assets where id = ?').get(syntheticAssetId)
      ).toEqual({ count: 0 })

      const rejection = new AppError('RESOURCE_NOT_FOUND', { resource: 'live2dPsdAsset' })
      const rejecting = new Live2DBuildService({
        db: ctx.db,
        clock: ctx.clock,
        audit: ctx.services.audit,
        events: ctx.eventStore,
        validatePsdAsset: () => {
          throw rejection
        }
      })
      const error = thrownError(() =>
        rejecting.freeze(seed.live2dProjectVersionId, freezeInput(fixture), IDS)
      )
      expect(error).toBe(rejection)
    } finally {
      await ctx.close()
    }
  })

  it('does not create a job row while freezing', async () => {
    const fixture = await readyFixture()
    const { ctx, seed } = fixture
    try {
      const jobsBefore = ctx.db.prepare('select count(*) as count from jobs').get()
      ctx.services.live2dBuilds.freeze(seed.live2dProjectVersionId, freezeInput(fixture), IDS)
      expect(ctx.db.prepare('select count(*) as count from jobs').get()).toEqual(jobsBefore)
    } finally {
      await ctx.close()
    }
  })

  it('requires the project version, documents, job and PSD asset', async () => {
    const fixture = await readyFixture()
    const { ctx, seed } = fixture
    try {
      const input = freezeInput(fixture)
      const unknownVersion = thrownError(() =>
        ctx.services.live2dBuilds.freeze(newId('live2dProjectVersion'), input, IDS)
      )
      expect(unknownVersion.code).toBe('RESOURCE_NOT_FOUND')
      expect(unknownVersion.details).toEqual({ resource: 'live2dProjectVersion' })

      const malformedVersion = thrownError(() =>
        ctx.services.live2dBuilds.freeze('l2dpv_invalid', input, IDS)
      )
      expect(malformedVersion.code).toBe('RESOURCE_NOT_FOUND')
      expect(malformedVersion.details).toEqual({ resource: 'live2dProjectVersion' })

      for (const jobId of [newId('job'), 'job_invalid']) {
        const error = thrownError(() =>
          ctx.services.live2dBuilds.freeze(seed.live2dProjectVersionId, { ...input, jobId }, IDS)
        )
        expect(error.code).toBe('RESOURCE_NOT_FOUND')
        expect(error.details).toEqual({ resource: 'job' })
      }

      for (const bindingReadyPsdAssetId of [newId('asset'), newId('live2dPsdAsset')]) {
        const error = thrownError(() =>
          ctx.services.live2dBuilds.freeze(
            seed.live2dProjectVersionId,
            { ...input, bindingReadyPsdAssetId },
            IDS
          )
        )
        expect(error.code).toBe('RESOURCE_NOT_FOUND')
        expect(error.details).toEqual({ resource: 'live2dPsdAsset' })
      }
      const malformed = thrownError(() =>
        ctx.services.live2dBuilds.freeze(
          seed.live2dProjectVersionId,
          { ...input, bindingReadyPsdAssetId: 'ast_invalid' },
          IDS
        )
      )
      expect(malformed.code).toBe('RESOURCE_NOT_FOUND')
      expect(malformed.details).toEqual({ resource: 'asset' })

      // 文档编辑操作外键会拦住删除；这里直接清空该文档历史以构造缺失文档。
      ctx.db.prepare('delete from live2d_edit_operations where document_id = ?').run(seed.documentIds.rig)
      ctx.db.prepare('delete from live2d_documents where id = ?').run(seed.documentIds.rig)
      const missingDocument = thrownError(() =>
        ctx.services.live2dBuilds.freeze(seed.live2dProjectVersionId, input, IDS)
      )
      expect(missingDocument.code).toBe('RESOURCE_NOT_FOUND')
      expect(missingDocument.details).toEqual({ resource: 'live2dDocument' })

      const invalidTransform = thrownError(() =>
        ctx.services.live2dBuilds.freeze(
          seed.live2dProjectVersionId,
          { ...input, canvasTransform: [] as unknown as Record<string, unknown> },
          IDS
        )
      )
      expect(invalidTransform.code).toBe('REQUEST_INVALID')

      const invalidBinder = thrownError(() =>
        ctx.services.live2dBuilds.freeze(seed.live2dProjectVersionId, { ...input, binderVersion: '' }, IDS)
      )
      expect(invalidBinder.code).toBe('REQUEST_INVALID')

      for (const buildId of [newId('modelBuild'), 'bld_invalid', newId('modelArtifact')]) {
        const error = thrownError(() => ctx.services.live2dBuilds.get(buildId))
        expect(error.code).toBe('RESOURCE_NOT_FOUND')
        expect(error.details).toEqual({ resource: 'modelBuild' })
      }
    } finally {
      await ctx.close()
    }
  })
})
