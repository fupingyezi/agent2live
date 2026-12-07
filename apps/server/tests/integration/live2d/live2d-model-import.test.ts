import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { hashCanonical, sha256Hex } from '@agent2live/contracts'
import { AppError } from '../../../src/platform/errors'
import { ModelBundleStore } from '../../../src/domains/live2d/rig/model-bundle-store'
import { buildZipArchive } from '../../../src/domains/live2d/rig/model-archive'
import {
  ExternalModelImportService,
  MODEL_IMPORT_SCHEMA_VERSION,
  type ModelImportManifest
} from '../../../src/domains/live2d/rig/model-import'
import type { ModelArchiveLimits } from '../../../src/domains/live2d/rig/model-archive'
import type { RequestIds } from '../../../src/platform/services/request-ids'
import { createTestApp, type TestApp } from '../../helpers/app'
import {
  moc3Bytes,
  modelPackageBytes,
  modelPackageEntries,
  pngHeader,
  rawZipArchive,
  type ModelTexture
} from '../../helpers/live2d-model-fixture'
import { multipartPayload } from '../../helpers/seed-prompt'
import { seedLive2DM0, type Live2DM0Seed } from '../../helpers/seed-live2d-m0'

const IDS: RequestIds = { requestId: 'live2d-model-import-test', traceId: 'live2d-model-import-test' }

interface ImportFixture {
  ctx: TestApp
  seed: Live2DM0Seed
  service: ExternalModelImportService
  importsRoot: string
}

async function importFixture(limits?: Partial<ModelArchiveLimits>): Promise<ImportFixture> {
  const ctx = await createTestApp()
  const seed = await seedLive2DM0(ctx)
  ctx.db
    .prepare(`update live2d_project_versions set stage = 'rig' where id = ?`)
    .run(seed.live2dProjectVersionId)
  const importsRoot = join(ctx.dataDir, 'live2d-imports')
  const service =
    limits === undefined
      ? ctx.services.live2dModelImports
      : new ExternalModelImportService({
          db: ctx.db,
          clock: ctx.clock,
          audit: ctx.services.audit,
          events: ctx.eventStore,
          idempotency: ctx.services.idempotency,
          bundles: new ModelBundleStore(ctx.dataDir),
          importRoot: importsRoot,
          limits
        })
  return { ctx, seed, service, importsRoot }
}

async function thrownImport(run: () => Promise<unknown>): Promise<AppError> {
  try {
    await run()
  } catch (error) {
    return error as AppError
  }
  throw new Error('expected the import to fail')
}

function thrown(run: () => unknown): AppError {
  try {
    run()
  } catch (error) {
    return error as AppError
  }
  throw new Error('expected the call to throw')
}

function countRows(ctx: TestApp, table: string, where = ''): number {
  const row = ctx.db.prepare(`select count(*) as count from ${table} ${where}`).get() as {
    count: number
  }
  return row.count
}

function documentRows(ctx: TestApp, seed: Live2DM0Seed): unknown[] {
  return ctx.db
    .prepare(
      `select id, kind, content_hash, row_version from live2d_documents
       where live2d_project_version_id = ? order by kind`
    )
    .all(seed.live2dProjectVersionId)
}

function bigTexture(path: string, fill: number): ModelTexture {
  const bytes = new Uint8Array(40 * 1024)
  bytes.set(pngHeader(64, 64))
  bytes.fill(fill, 33)
  return { path, bytes }
}

describe('live2d external model import safety', () => {
  it('rejects zip-slip, absolute, backslash, duplicate, symlink, encrypted and bomb archives', async () => {
    const fixture = await importFixture()
    const { ctx, seed, service, importsRoot } = fixture
    const symlinkAttributes = (0xa1ff << 16) >>> 0
    const cases: Array<{ name: string; bytes: Uint8Array; code: string }> = [
      {
        name: 'zip-slip',
        bytes: rawZipArchive([{ name: '../escape.png', bytes: pngHeader(8, 8) }]),
        code: 'MODEL_REFERENCE_INVALID'
      },
      {
        name: 'absolute path',
        bytes: rawZipArchive([{ name: '/etc/escape.png', bytes: pngHeader(8, 8) }]),
        code: 'MODEL_REFERENCE_INVALID'
      },
      {
        name: 'backslash path',
        bytes: rawZipArchive([{ name: 'textures\\escape.png', bytes: pngHeader(8, 8) }]),
        code: 'MODEL_REFERENCE_INVALID'
      },
      {
        name: 'duplicate normalized path',
        bytes: rawZipArchive([
          { name: 'textures/texture_00.png', bytes: pngHeader(8, 8) },
          { name: 'textures/texture_00.png', bytes: pngHeader(8, 8) }
        ]),
        code: 'MODEL_REFERENCE_INVALID'
      },
      {
        name: 'symlink entry',
        bytes: rawZipArchive([
          {
            name: 'textures/texture_00.png',
            bytes: pngHeader(8, 8),
            externalAttributes: symlinkAttributes
          }
        ]),
        code: 'MODEL_QC_FAILED'
      },
      {
        name: 'encrypted entry',
        bytes: rawZipArchive([{ name: 'textures/texture_00.png', bytes: pngHeader(8, 8), flags: 1 }]),
        code: 'MODEL_QC_FAILED'
      },
      {
        name: 'decompression ratio',
        bytes: rawZipArchive([
          { name: 'textures/bomb.png', bytes: new Uint8Array(2 * 1024 * 1024), method: 8 }
        ]),
        code: 'MODEL_QC_FAILED'
      }
    ]
    try {
      for (const [index, testCase] of cases.entries()) {
        const error = await thrownImport(() =>
          service.importZip(seed.live2dProjectVersionId, testCase.bytes, `model-import-safety-${index}`, IDS)
        )
        expect(error.code, testCase.name).toBe(testCase.code)
        expect(countRows(ctx, 'model_builds'), testCase.name).toBe(0)
        expect(countRows(ctx, 'model_artifacts'), testCase.name).toBe(0)
        expect(readdirSync(importsRoot), testCase.name).toEqual([])
      }
    } finally {
      await ctx.close()
    }
  })

  it('rejects archives beyond the entry count and total extracted size limits', async () => {
    const entryLimited = await importFixture({ maxEntries: 3 })
    try {
      const error = await thrownImport(() =>
        entryLimited.service.importZip(
          entryLimited.seed.live2dProjectVersionId,
          modelPackageBytes(),
          'model-import-entry-limit',
          IDS
        )
      )
      expect(error.code).toBe('MODEL_QC_FAILED')
      expect(countRows(entryLimited.ctx, 'model_builds')).toBe(0)
      expect(readdirSync(entryLimited.importsRoot)).toEqual([])
    } finally {
      await entryLimited.ctx.close()
    }

    const sizeLimited = await importFixture({ maxTotalBytes: 64 * 1024 })
    try {
      const textures = [bigTexture('textures/texture_00.png', 1), bigTexture('textures/texture_01.png', 2)]
      const error = await thrownImport(() =>
        sizeLimited.service.importZip(
          sizeLimited.seed.live2dProjectVersionId,
          modelPackageBytes({ textures }),
          'model-import-total-limit',
          IDS
        )
      )
      expect(error.code).toBe('MODEL_QC_FAILED')
      expect(countRows(sizeLimited.ctx, 'model_builds')).toBe(0)
      expect(readdirSync(sizeLimited.importsRoot)).toEqual([])
    } finally {
      await sizeLimited.ctx.close()
    }
  })

  it('rejects missing entries, references, bad moc3 headers, oversized textures and multiple entries', async () => {
    const fixture = await importFixture()
    const { ctx, seed, service, importsRoot } = fixture
    const cases: Array<{ name: string; bytes: Uint8Array; code: string }> = [
      {
        name: 'missing model3 entry',
        bytes: modelPackageBytes({ includeModelEntry: false }),
        code: 'MODEL_ENTRY_NOT_FOUND'
      },
      {
        name: 'missing texture',
        bytes: modelPackageBytes({ textureReferences: ['textures/missing.png'] }),
        code: 'MODEL_REFERENCE_INVALID'
      },
      {
        name: 'wrong moc3 magic',
        bytes: modelPackageBytes({ mocMagic: 'MOCX' }),
        code: 'MODEL_QC_FAILED'
      },
      {
        name: 'unsupported moc version',
        bytes: modelPackageBytes({ mocVersion: 9 }),
        code: 'MODEL_RUNTIME_INCOMPATIBLE'
      },
      {
        name: 'oversized texture',
        bytes: modelPackageBytes({
          textures: [{ path: 'textures/texture_00.png', bytes: pngHeader(9000, 64) }]
        }),
        code: 'MODEL_QC_FAILED'
      },
      {
        name: 'multiple candidate entries',
        bytes: modelPackageBytes({
          extraEntries: [{ relativePath: 'Other.model3.json', bytes: Buffer.from('{}') }]
        }),
        code: 'MODEL_ENTRY_NOT_FOUND'
      }
    ]
    try {
      for (const [index, testCase] of cases.entries()) {
        const error = await thrownImport(() =>
          service.importZip(
            seed.live2dProjectVersionId,
            testCase.bytes,
            `model-import-validation-${index}`,
            IDS
          )
        )
        expect(error.code, testCase.name).toBe(testCase.code)
        expect(countRows(ctx, 'model_builds'), testCase.name).toBe(0)
        expect(countRows(ctx, 'model_artifacts'), testCase.name).toBe(0)
        expect(readdirSync(importsRoot), testCase.name).toEqual([])
      }
    } finally {
      await ctx.close()
    }
  })
})

describe('live2d external model import', () => {
  it('imports a valid package as one external build and artifact without PSD or Binder', async () => {
    const fixture = await importFixture()
    const { ctx, seed, service, importsRoot } = fixture
    try {
      const beforeDocuments = documentRows(ctx, seed)
      const bytes = modelPackageBytes()
      const result = await service.importZip(
        seed.live2dProjectVersionId,
        bytes,
        'model-import-valid-0001',
        IDS
      )
      expect(result).toMatchObject({
        buildId: expect.stringMatching(/^bld_/),
        artifactId: expect.stringMatching(/^mdl_/),
        jobId: expect.stringMatching(/^job_/)
      })

      const build = ctx.services.live2dBuilds.get(result.buildId)
      expect(build).toMatchObject({
        live2dProjectVersionId: seed.live2dProjectVersionId,
        sourceKind: 'external_import',
        bindingReadyPsdAssetId: null,
        binderVersion: 'external-import',
        status: 'validation_pending',
        jobId: result.jobId,
        layerState: {},
        rigState: {},
        canvasTransform: {}
      })
      expect(build.finishedAt).not.toBeNull()
      expect(build.inputHash).toBe(hashCanonical(build.inputManifest))
      const manifest = build.inputManifest as unknown as ModelImportManifest
      expect(manifest).toMatchObject({
        schemaVersion: MODEL_IMPORT_SCHEMA_VERSION,
        sourceKind: 'external_import',
        live2dProjectVersionId: seed.live2dProjectVersionId,
        archiveSha256: sha256Hex(bytes),
        entry: 'Haru.model3.json',
        cubismCoreVersion: 'cubism-4.2',
        runtimeVersion: 'live2d-runtime/1'
      })
      expect(manifest.files.map((file) => file.path)).toEqual(
        modelPackageEntries()
          .map((entry) => entry.relativePath)
          .sort()
      )
      expect(manifest.validation).toMatchObject({
        entry: 'Haru.model3.json',
        mocVersion: 4,
        capabilities: { motions: ['Idle'], expressions: 1, physics: true, pose: false },
        warnings: []
      })

      const buildRow = ctx.db
        .prepare(
          `select source_kind, binding_ready_psd_asset_id, model_manifest_hash, input_hash,
                  preparation_document_hash, status, job_id
           from model_builds where id = ?`
        )
        .get(result.buildId) as Record<string, unknown>
      expect(buildRow).toMatchObject({
        source_kind: 'external_import',
        binding_ready_psd_asset_id: null,
        model_manifest_hash: build.inputHash,
        input_hash: build.inputHash,
        status: 'validation_pending',
        job_id: result.jobId
      })
      expect(buildRow['preparation_document_hash']).toMatch(/^[0-9a-f]{64}$/)

      const artifact = ctx.db
        .prepare(
          `select entry, moc_version, cubism_core_version, runtime_version, bundle_id
           from model_artifacts where model_build_id = ?`
        )
        .get(result.buildId) as Record<string, unknown>
      expect(artifact).toMatchObject({
        entry: 'Haru.model3.json',
        moc_version: 4,
        cubism_core_version: 'cubism-4.2',
        runtime_version: 'live2d-runtime/1'
      })

      const job = ctx.services.jobs.get(result.jobId)
      expect(job).toMatchObject({ type: 'live2d.model_import', status: 'succeeded' })
      expect(countRows(ctx, 'jobs', `where status = 'queued'`)).toBe(0)
      expect(countRows(ctx, 'model_builds')).toBe(1)
      expect(countRows(ctx, 'model_artifacts')).toBe(1)
      expect(countRows(ctx, 'model_bundles')).toBe(1)
      expect(countRows(ctx, 'live2d_psd_assets')).toBe(0)

      const staged = join(importsRoot, result.buildId, 'Haru.model3.json')
      expect(existsSync(staged)).toBe(true)
      expect(readFileSync(staged).byteLength).toBeGreaterThan(0)
      expect(documentRows(ctx, seed)).toEqual(beforeDocuments)
      const versionRow = ctx.db
        .prepare('select stage from live2d_project_versions where id = ?')
        .get(seed.live2dProjectVersionId) as { stage: string }
      expect(versionRow.stage).toBe('rig')

      await ctx.services.jobs.tick()
      expect(countRows(ctx, 'model_artifacts')).toBe(1)
      expect(ctx.services.live2dBuilds.get(result.buildId).status).toBe('validation_pending')
    } finally {
      await ctx.close()
    }
  })

  it('previews the imported build and only becomes handoff_ready after stage validation', async () => {
    const fixture = await importFixture()
    const { ctx, seed, service } = fixture
    try {
      const result = await service.importZip(
        seed.live2dProjectVersionId,
        modelPackageBytes(),
        'model-import-handoff-0001',
        IDS
      )
      const preview = await ctx.services.live2dModelPreviews.get(result.buildId)
      expect(preview).toEqual({
        modelUrl: `agent2live-model://models/${result.buildId}/Haru.model3.json`,
        entry: 'Haru.model3.json'
      })

      const imported = ctx.services.live2dBuilds.get(result.buildId)
      const early = thrown(() =>
        ctx.services.live2dBuilds.markHandoffReady(
          seed.live2dProjectVersionId,
          imported.id,
          imported.rowVersion,
          IDS
        )
      )
      expect(early.code).toBe('REQUEST_INVALID')
      expect(early.details).toMatchObject({ reason: 'stage validation evidence is missing' })

      const staged = ctx.services.live2dBuilds.recordStageValidation(
        result.buildId,
        {
          modelLoaded: true,
          idlePassed: true,
          probes: {
            idle: { passed: true, required: true },
            motion: { passed: true, required: true },
            expression: { passed: true, required: true }
          },
          parameterIds: [
            'ParamAngleX',
            'ParamAngleY',
            'ParamAngleZ',
            'ParamEyeLOpen',
            'ParamEyeROpen',
            'ParamMouthOpenY',
            'ParamBreath'
          ]
        },
        imported.rowVersion,
        IDS
      )
      expect(staged.status).toBe('validation_pending')

      const version = ctx.services.live2dBuilds.markHandoffReady(
        seed.live2dProjectVersionId,
        staged.id,
        staged.rowVersion,
        IDS
      )
      expect(version.stage).toBe('handoff_ready')
      expect(ctx.services.live2dBuilds.get(result.buildId).status).toBe('handoff_ready')
    } finally {
      await ctx.close()
    }
  })

  it('hands off an import from the preparation stage without PSD or rig documents', async () => {
    const fixture = await importFixture()
    const { ctx, seed, service } = fixture
    try {
      ctx.db
        .prepare(`update live2d_project_versions set stage = 'preparation' where id = ?`)
        .run(seed.live2dProjectVersionId)
      const result = await service.importZip(
        seed.live2dProjectVersionId,
        modelPackageBytes(),
        'model-import-preparation-0001',
        IDS
      )
      const imported = ctx.services.live2dBuilds.get(result.buildId)
      const staged = ctx.services.live2dBuilds.recordStageValidation(
        result.buildId,
        {
          modelLoaded: true,
          idlePassed: true,
          probes: {
            idle: { passed: true, required: true },
            motion: { passed: true, required: true },
            expression: { passed: true, required: true }
          },
          parameterIds: [
            'ParamAngleX',
            'ParamAngleY',
            'ParamAngleZ',
            'ParamEyeLOpen',
            'ParamEyeROpen',
            'ParamMouthOpenY',
            'ParamBreath'
          ]
        },
        imported.rowVersion,
        IDS
      )
      const version = ctx.services.live2dBuilds.markHandoffReady(
        seed.live2dProjectVersionId,
        staged.id,
        staged.rowVersion,
        IDS
      )
      expect(version.stage).toBe('handoff_ready')
      expect(ctx.services.live2dBuilds.get(result.buildId).status).toBe('handoff_ready')
    } finally {
      await ctx.close()
    }
  })

  it('imports a nested model package and previews its entry under the same folder', async () => {
    const fixture = await importFixture()
    const { ctx, seed, service } = fixture
    try {
      const entry = 'Folder/Haru.model3.json'
      const entries = [
        { relativePath: 'Folder/Haru.moc3', bytes: moc3Bytes(4) },
        { relativePath: 'Folder/textures/texture_00.png', bytes: pngHeader(64, 64) },
        {
          relativePath: 'Folder/motions/idle.motion3.json',
          bytes: Buffer.from('{"Version":3}', 'utf8')
        },
        {
          relativePath: entry,
          bytes: Buffer.from(
            JSON.stringify({
              Version: 3,
              FileReferences: {
                Moc: 'Haru.moc3',
                Textures: ['textures/texture_00.png'],
                Motions: { Idle: [{ File: 'motions/idle.motion3.json' }] }
              },
              Groups: [{ Name: 'LipSync', Ids: ['PARAM_MOUTH_OPEN_Y'] }]
            }),
            'utf8'
          )
        }
      ]
      const result = await service.importZip(
        seed.live2dProjectVersionId,
        buildZipArchive(entries),
        'model-import-nested-0001',
        IDS
      )
      const build = ctx.services.live2dBuilds.get(result.buildId)
      expect(build.status).toBe('validation_pending')
      const preview = await ctx.services.live2dModelPreviews.get(result.buildId)
      expect(preview).toEqual({
        modelUrl: `agent2live-model://models/${result.buildId}/Folder/Haru.model3.json`,
        entry
      })
      expect(existsSync(join(ctx.dataDir, 'live2d-models', result.buildId, entry))).toBe(true)
    } finally {
      await ctx.close()
    }
  })

  it('accepts a legacy v1 moc package', async () => {
    const fixture = await importFixture()
    const { ctx, seed, service } = fixture
    try {
      const v1 = await service.importZip(
        seed.live2dProjectVersionId,
        modelPackageBytes({ mocVersion: 1 }),
        'model-import-moc-v1',
        IDS
      )
      const build = ctx.services.live2dBuilds.get(v1.buildId)
      expect(build.status).toBe('validation_pending')
      expect(build.stageValidation['mocVersion']).toBe(1)
    } finally {
      await ctx.close()
    }
  })

  it('replays the same key and archive, rejects different bytes and dedupes bundles', async () => {
    const fixture = await importFixture()
    const { ctx, seed, service } = fixture
    try {
      const bytes = modelPackageBytes()
      const first = await service.importZip(
        seed.live2dProjectVersionId,
        bytes,
        'model-import-idempotent-0001',
        IDS
      )
      const replay = await service.importZipWithStatus(
        seed.live2dProjectVersionId,
        bytes,
        'model-import-idempotent-0001',
        IDS
      )
      expect(replay.replayed).toBe(true)
      expect(replay).toMatchObject({
        buildId: first.buildId,
        artifactId: first.artifactId,
        jobId: first.jobId
      })
      expect(countRows(ctx, 'model_builds')).toBe(1)
      expect(countRows(ctx, 'model_artifacts')).toBe(1)

      const reused = await thrownImport(() =>
        service.importZip(
          seed.live2dProjectVersionId,
          modelPackageBytes({
            textures: [{ path: 'textures/texture_00.png', bytes: pngHeader(32, 32) }]
          }),
          'model-import-idempotent-0001',
          IDS
        )
      )
      expect(reused.code).toBe('IDEMPOTENCY_KEY_REUSED')
      expect(countRows(ctx, 'model_builds')).toBe(1)

      const second = await service.importZip(
        seed.live2dProjectVersionId,
        bytes,
        'model-import-idempotent-0002',
        IDS
      )
      expect(second.buildId).not.toBe(first.buildId)
      expect(countRows(ctx, 'model_builds')).toBe(2)
      expect(countRows(ctx, 'model_artifacts')).toBe(2)
      expect(countRows(ctx, 'model_bundles')).toBe(1)
    } finally {
      await ctx.close()
    }
  })

  it('serves the import over multipart with 201 creation and 200 replay', async () => {
    const fixture = await importFixture()
    const { ctx, seed } = fixture
    try {
      const bytes = modelPackageBytes()
      const form = new FormData()
      form.append('file', new Blob([new Uint8Array(bytes)], { type: 'application/zip' }), 'Haru.zip')
      const packed = await multipartPayload(form)
      const url = `/api/v1/live2d-project-versions/${seed.live2dProjectVersionId}/model-imports`

      const noKey = await ctx.app.inject({
        method: 'POST',
        url,
        headers: { ...ctx.auth, 'content-type': packed.contentType },
        payload: packed.payload
      })
      expect(noKey.statusCode).toBe(428)

      const created = await ctx.app.inject({
        method: 'POST',
        url,
        headers: {
          ...ctx.auth,
          'content-type': packed.contentType,
          'idempotency-key': 'model-import-route-0001'
        },
        payload: packed.payload
      })
      expect(created.statusCode).toBe(201)
      const body = created.json<{ buildId: string; artifactId: string; jobId: string }>()
      expect(body).toMatchObject({
        buildId: expect.stringMatching(/^bld_/),
        artifactId: expect.stringMatching(/^mdl_/),
        jobId: expect.stringMatching(/^job_/)
      })
      expect(created.headers.location).toBe(`/api/v1/model-builds/${body.buildId}`)

      const replay = await ctx.app.inject({
        method: 'POST',
        url,
        headers: {
          ...ctx.auth,
          'content-type': packed.contentType,
          'idempotency-key': 'model-import-route-0001'
        },
        payload: packed.payload
      })
      expect(replay.statusCode).toBe(200)
      expect(replay.json()).toEqual(body)

      const corruptForm = new FormData()
      corruptForm.append('file', new Blob([new Uint8Array(Buffer.from('not a zip'))]), 'broken.zip')
      const corrupt = await multipartPayload(corruptForm)
      const rejected = await ctx.app.inject({
        method: 'POST',
        url,
        headers: {
          ...ctx.auth,
          'content-type': corrupt.contentType,
          'idempotency-key': 'model-import-route-0002'
        },
        payload: corrupt.payload
      })
      expect(rejected.statusCode).toBe(422)
      expect(rejected.json()).toMatchObject({ error: { code: 'MODEL_QC_FAILED' } })
      expect(countRows(ctx, 'model_builds')).toBe(1)
    } finally {
      await ctx.close()
    }
  })
})
