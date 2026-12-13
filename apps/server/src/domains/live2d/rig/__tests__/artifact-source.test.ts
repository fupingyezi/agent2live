import { describe, expect, it } from 'vitest'
import { hashCanonical, newId, sha256Hex } from '@agent2live/contracts'
import { createTestApp } from '../../../../../tests/helpers/app'
import { seedLive2DM0 } from '../../../../../tests/helpers/seed-live2d-m0'
import { buildZipArchive } from '../model-archive'
import { ModelBundleStore } from '../model-bundle-store'
import { ModelPreviewService } from '../preview-service'

const ENTRY = 'model3.json'

function seedBuild(fixture: Awaited<ReturnType<typeof createTestApp>>, versionId: string): string {
  const now = fixture.clock.now()
  const jobId = newId('job')
  fixture.db
    .prepare(
      `insert into jobs
       (id, type, status, payload_json, payload_hash, attempts, max_attempts, side_effect,
        created_at, updated_at)
       values (?, 'live2d.model_import', 'succeeded', '{}', ?, 1, 1, 'idempotent', ?, ?)`
    )
    .run(jobId, hashCanonical({ jobId }), now, now)

  const buildId = newId('modelBuild')
  const manifestHash = hashCanonical({ buildId })
  fixture.db
    .prepare(
      `insert into model_builds
       (id, live2d_project_version_id, source_kind, binding_ready_psd_asset_id,
        preparation_document_hash, layer_state_json, rig_state_json, canvas_transform_json,
        input_manifest_json, input_hash, model_manifest_hash, binder_version, status,
        stage_validation_json, job_id, row_version, created_at, finished_at)
       values (?, ?, 'external_import', null, ?, '{}', '{}', '{}', ?, ?, ?, 'test',
               'handoff_ready', '{}', ?, 1, ?, ?)`
    )
    .run(buildId, versionId, manifestHash, '{}', manifestHash, manifestHash, jobId, now, now)
  return buildId
}

function seedBundle(fixture: Awaited<ReturnType<typeof createTestApp>>): string {
  const archive = buildZipArchive([{ relativePath: ENTRY, bytes: new TextEncoder().encode('{"Version":3}') }])
  const store = new ModelBundleStore(fixture.dataDir)
  const stored = store.put(archive)
  const bundleId = newId('modelBundle')
  fixture.db
    .prepare(
      `insert into model_bundles (id, sha256, byte_size, storage_key, entry, created_at)
       values (?, ?, ?, ?, ?, ?)`
    )
    .run(bundleId, stored.sha256, stored.byteSize, stored.storageKey, ENTRY, fixture.clock.now())
  return bundleId
}

function insertArtifact(
  fixture: Awaited<ReturnType<typeof createTestApp>>,
  input: { sourceKind: 'model_build' | 'pet_model_import'; sourceId: string; bundleId: string }
): string {
  const artifactId = newId('modelArtifact')
  fixture.db
    .prepare(
      `insert into model_artifacts
       (id, source_kind, source_id, model_build_id, bundle_id, entry, content_digest,
        moc_version, cubism_core_version, runtime_version, capabilities_json, handed_off_at,
        handoff_target)
       values (?, ?, ?, ?, ?, ?, ?, 4, '5.0.0', 'test', '{}', null, null)`
    )
    .run(
      artifactId,
      input.sourceKind,
      input.sourceId,
      input.sourceKind === 'model_build' ? input.sourceId : null,
      input.bundleId,
      ENTRY,
      sha256Hex(new TextEncoder().encode('{"Version":3}'))
    )
  if (input.sourceKind === 'pet_model_import') {
    fixture.db
      .prepare(
        `insert into pet_model_imports (id, artifact_id, status, created_at)
         values (?, ?, 'validated', ?)`
      )
      .run(input.sourceId, artifactId, fixture.clock.now())
  }
  return artifactId
}

describe('model artifact preview sources', () => {
  it('previews build and pet-import artifacts through the same bundle contract', async () => {
    const fixture = await createTestApp()
    try {
      const seed = await seedLive2DM0(fixture)
      const bundleId = seedBundle(fixture)
      const buildId = seedBuild(fixture, seed.live2dProjectVersionId)
      const buildArtifactId = insertArtifact(fixture, {
        sourceKind: 'model_build',
        sourceId: buildId,
        bundleId
      })
      const importArtifactId = insertArtifact(fixture, {
        sourceKind: 'pet_model_import',
        sourceId: newId('petModelImport'),
        bundleId
      })
      const previews = new ModelPreviewService({ db: fixture.db, dataDir: fixture.dataDir })

      await expect(previews.getByArtifact(buildArtifactId)).resolves.toEqual({
        modelUrl: `agent2live-model://models/${buildId}/${ENTRY}`,
        entry: ENTRY
      })
      await expect(previews.getByArtifact(importArtifactId)).resolves.toMatchObject({ entry: ENTRY })
      await expect(previews.getByBuild(buildId)).resolves.toMatchObject({ entry: ENTRY })

      fixture.db
        .prepare('update pet_model_imports set status = ? where artifact_id = ?')
        .run('pending', importArtifactId)
      await expect(previews.getByArtifact(importArtifactId)).rejects.toMatchObject({
        code: 'MODEL_ENTRY_NOT_FOUND'
      })
    } finally {
      await fixture.close()
    }
  })

  it('serializes concurrent first-use extraction for one artifact', async () => {
    const fixture = await createTestApp()
    try {
      const bundleId = seedBundle(fixture)
      const importId = newId('petModelImport')
      const artifactId = insertArtifact(fixture, {
        sourceKind: 'pet_model_import',
        sourceId: importId,
        bundleId
      })
      const previews = new ModelPreviewService({ db: fixture.db, dataDir: fixture.dataDir })

      const results = await Promise.all(Array.from({ length: 8 }, () => previews.getByArtifact(artifactId)))
      expect(results).toEqual(
        Array.from({ length: 8 }, () => ({
          modelUrl: `agent2live-model://models/${importId}/${ENTRY}`,
          entry: ENTRY
        }))
      )
    } finally {
      await fixture.close()
    }
  })
})
