import Database from 'better-sqlite3'
import { copyFileSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { EventStore } from '../../../src/platform/events/store'
import { migrate } from '../../../src/platform/db/migrate'
import { openDatabase } from '../../../src/platform/db/client'
import { createTestDatabase } from '../../helpers/app'

const migrations = fileURLToPath(new URL('../../../migrations', import.meta.url))

const CHARACTER_ID = 'chr_01J00000000000000000000000'

interface PetSeedOptions {
  enabled: number
  characterId?: string
  modelType?: 'live2d' | 'import' | null
  modelId?: string | null
  activeModelId?: string | null
}

interface ModelFixture {
  buildVersionA: string
  artifactA: string
  artifactB: string
  artifactImport: string
  importId: string
}

function seedCharacter(db: Database.Database, id = CHARACTER_ID): void {
  db.prepare(
    `insert or ignore into characters
     (id, title, summary, active_brief_version_id, created_at, updated_at, row_version)
     values (?, '紫苑', null, null, 1, 1, 1)`
  ).run(id)
}

function insertPet(db: Database.Database, id: string, options: PetSeedOptions): void {
  const characterId = options.characterId ?? CHARACTER_ID
  seedCharacter(db, characterId)
  db.prepare(
    `insert into pets
     (id, name, character_id, model_type, model_id, active_model_id, avatar_asset_id,
      window_config_json, enabled, last_started_at, deleted_at, created_at, updated_at, row_version)
     values (?, ?, ?, ?, ?, ?, null, ?, ?, null, null, 1, 1, 1)`
  ).run(
    id,
    id === 'pet-a' ? '紫苑' : '白芷',
    characterId,
    options.modelType ?? null,
    options.modelId ?? null,
    options.activeModelId ?? null,
    JSON.stringify({ x: 20, y: 30, displayId: 1, scale: 1, clickThrough: false }),
    options.enabled
  )
}

function insertBuild(db: Database.Database, id: string, versionId: string): void {
  db.prepare(
    `insert into model_builds
     (id, live2d_project_version_id, source_kind, binding_ready_psd_asset_id,
      preparation_document_hash, layer_state_json, rig_state_json, canvas_transform_json,
      input_manifest_json, input_hash, model_manifest_hash, binder_version, status,
      stage_validation_json, job_id, row_version, created_at, finished_at)
     values (?, ?, 'external_import', null, ?, '{}', '{}', '{}', '{}', ?, ?, 'test', 'handoff_ready',
             '{}', ?, 1, 1, 1)`
  ).run(id, versionId, '1'.repeat(64), '2'.repeat(64), '3'.repeat(64), `job_${id}`)
}

function insertArtifact(
  db: Database.Database,
  id: string,
  source: { kind: 'model_build' | 'pet_model_import'; id: string }
): void {
  db.prepare(
    `insert into model_artifacts
     (id, source_kind, source_id, model_build_id, bundle_id, entry, content_digest,
      moc_version, cubism_core_version, runtime_version, capabilities_json,
      handed_off_at, handoff_target)
     values (?, ?, ?, ?, ?, 'model.json', ?, 4, '4.2', '1.0', '{}', null, null)`
  ).run(
    id,
    source.kind,
    source.id,
    source.kind === 'model_build' ? source.id : null,
    `bnd_${id}`,
    '0'.repeat(64)
  )
}

function seedModelFixtures(db: Database.Database): ModelFixture {
  db.pragma('foreign_keys = OFF')
  try {
    insertBuild(db, 'bld_a', 'l2dpv_a')
    insertBuild(db, 'bld_b', 'l2dpv_b')
    insertArtifact(db, 'mdl_a', { kind: 'model_build', id: 'bld_a' })
    insertArtifact(db, 'mdl_b', { kind: 'model_build', id: 'bld_b' })
    insertArtifact(db, 'mdl_imp', { kind: 'pet_model_import', id: 'pmi_imp' })
    db.prepare(
      `insert into pet_model_imports (id, artifact_id, status, created_at)
       values ('pmi_imp', 'mdl_imp', 'validated', 1)`
    ).run()
  } finally {
    db.pragma('foreign_keys = ON')
  }
  return {
    buildVersionA: 'l2dpv_a',
    artifactA: 'mdl_a',
    artifactB: 'mdl_b',
    artifactImport: 'mdl_imp',
    importId: 'pmi_imp'
  }
}

function insertPersona(
  db: Database.Database,
  id: string,
  petId: string,
  modelType: 'live2d' | 'import',
  modelId: string,
  artifactId: string
): void {
  db.prepare(
    `insert into persona_versions
     (id, pet_id, model_artifact_id, model_type, model_id, character_brief_version_id,
      overrides_json, persona_json, prompt_hash, created_at)
     values (?, ?, ?, ?, ?, 'cbv_test', '{}', '{}', ?, 1)`
  ).run(id, petId, artifactId, modelType, modelId, '1'.repeat(64))
}

function insertMemorySpace(
  db: Database.Database,
  id: string,
  petId: string,
  modelType: 'live2d' | 'import',
  modelId: string,
  artifactId: string,
  namespace = 'character'
): void {
  db.prepare(
    `insert into memory_spaces
     (id, pet_id, model_artifact_id, model_type, model_id, namespace, created_at, row_version)
     values (?, ?, ?, ?, ?, ?, 1, 1)`
  ).run(id, petId, artifactId, modelType, modelId, namespace)
}

function insertBinding(
  db: Database.Database,
  id: string,
  petId: string,
  modelType: 'live2d' | 'import',
  modelId: string,
  artifactId: string,
  personaId: string,
  memorySpaceId: string
): void {
  db.prepare(
    `insert into runtime_bindings
     (id, pet_id, model_artifact_id, model_type, model_id, persona_version_id, motion_map_json,
      provider_connection_id, memory_space_id, chat_mode, updated_at, row_version)
     values (?, ?, ?, ?, ?, ?, '{}', null, ?, 'direct', 1, 1)`
  ).run(id, petId, artifactId, modelType, modelId, personaId, memorySpaceId)
}

function withForeignKeysOff(db: Database.Database, run: () => void): void {
  db.pragma('foreign_keys = OFF')
  try {
    run()
  } finally {
    db.pragma('foreign_keys = ON')
  }
}

describe('pet persistence schema', () => {
  it('keeps pet ownership consistent and allows only one enabled pet', () => {
    const ctx = createTestDatabase()
    try {
      insertPet(ctx.db, 'pet-a', { enabled: 1 })
      insertPet(ctx.db, 'pet-b', { enabled: 0 })
      expect(() => insertPet(ctx.db, 'pet-c', { enabled: 1 })).toThrow()
      expect(() =>
        ctx.db
          .prepare(
            `insert into runtime_bindings
             (id, pet_id, model_artifact_id, model_type, model_id, persona_version_id,
              motion_map_json, provider_connection_id, memory_space_id, chat_mode, updated_at, row_version)
             values ('rtb_bad', 'pet-a', 'mdl_missing', 'live2d', 'l2dpv_missing', 'per_missing', '{}',
                     null, 'msp_missing', 'direct', 1, 1)`
          )
          .run()
      ).toThrow()
      expect(() =>
        ctx.db.prepare(`update pets set window_config_json = 'not-json' where id = 'pet-a'`).run()
      ).toThrow()
    } finally {
      ctx.db.close()
    }
  })

  it('requires the active artifact to belong to the pet model', () => {
    const ctx = createTestDatabase()
    try {
      const models = seedModelFixtures(ctx.db)
      insertPet(ctx.db, 'pet-a', { enabled: 0 })
      insertPet(ctx.db, 'pet-b', { enabled: 0 })

      expect(() =>
        ctx.db
          .prepare('update pets set model_type = ?, model_id = ?, active_model_id = ? where id = ?')
          .run('live2d', models.buildVersionA, models.artifactB, 'pet-a')
      ).toThrow(/PET_ACTIVE_MODEL_MISMATCH/)
      expect(() =>
        ctx.db
          .prepare('update pets set model_type = ?, model_id = ?, active_model_id = ? where id = ?')
          .run('live2d', models.buildVersionA, models.artifactImport, 'pet-a')
      ).toThrow(/PET_ACTIVE_MODEL_MISMATCH/)
      expect(() =>
        ctx.db
          .prepare('update pets set model_type = ?, model_id = ?, active_model_id = ? where id = ?')
          .run('live2d', 'l2dpv_other', models.artifactA, 'pet-a')
      ).toThrow(/PET_ACTIVE_MODEL_MISMATCH/)
      expect(() =>
        ctx.db
          .prepare('update pets set model_type = ?, model_id = ?, active_model_id = ? where id = ?')
          .run('live2d', models.buildVersionA, models.artifactA, 'pet-a')
      ).not.toThrow()
      expect(() =>
        ctx.db
          .prepare('update pets set model_type = ?, model_id = ?, active_model_id = ? where id = ?')
          .run('live2d', models.buildVersionA, models.artifactB, 'pet-a')
      ).toThrow(/PET_ACTIVE_MODEL_MISMATCH/)
      expect(() =>
        ctx.db
          .prepare('update pets set model_type = ?, model_id = ?, active_model_id = ? where id = ?')
          .run('import', models.importId, models.artifactImport, 'pet-b')
      ).not.toThrow()
      expect(() =>
        ctx.db
          .prepare('update pets set model_type = ?, model_id = ?, active_model_id = ? where id = ?')
          .run('import', models.importId, models.artifactA, 'pet-b')
      ).toThrow(/PET_ACTIVE_MODEL_MISMATCH/)
    } finally {
      ctx.db.close()
    }
  })
})

describe('pet model binding schema', () => {
  it('keeps runtime bindings, memory spaces and personas on the pet model', () => {
    const ctx = createTestDatabase()
    try {
      const models = seedModelFixtures(ctx.db)
      insertPet(ctx.db, 'pet-a', {
        enabled: 0,
        modelType: 'live2d',
        modelId: models.buildVersionA,
        activeModelId: models.artifactA
      })
      insertPet(ctx.db, 'pet-b', {
        enabled: 0,
        modelType: 'live2d',
        modelId: models.buildVersionA,
        activeModelId: models.artifactA
      })
      withForeignKeysOff(ctx.db, () => {
        insertPersona(ctx.db, 'per_a', 'pet-a', 'live2d', models.buildVersionA, models.artifactA)
        insertMemorySpace(ctx.db, 'msp_a', 'pet-a', 'live2d', models.buildVersionA, models.artifactA)
        expect(() =>
          insertBinding(
            ctx.db,
            'rtb_a',
            'pet-a',
            'live2d',
            models.buildVersionA,
            models.artifactA,
            'per_a',
            'msp_a'
          )
        ).not.toThrow()
        expect(() =>
          insertBinding(
            ctx.db,
            'rtb_mismatch',
            'pet-b',
            'import',
            models.importId,
            models.artifactImport,
            'per_a',
            'msp_a'
          )
        ).toThrow(/PET_MODEL_MISMATCH/)
        expect(() =>
          insertBinding(
            ctx.db,
            'rtb_duplicate',
            'pet-a',
            'live2d',
            models.buildVersionA,
            models.artifactA,
            'per_a',
            'msp_a'
          )
        ).toThrow()
        expect(() =>
          insertMemorySpace(
            ctx.db,
            'msp_duplicate',
            'pet-a',
            'live2d',
            models.buildVersionA,
            models.artifactA
          )
        ).toThrow()
      })
    } finally {
      ctx.db.close()
    }
  })
})

describe('pet persona snapshot', () => {
  it('keeps persona snapshots immutable', () => {
    const ctx = createTestDatabase()
    try {
      const models = seedModelFixtures(ctx.db)
      insertPet(ctx.db, 'pet-a', {
        enabled: 0,
        modelType: 'live2d',
        modelId: models.buildVersionA,
        activeModelId: models.artifactA
      })
      withForeignKeysOff(ctx.db, () => {
        insertPersona(ctx.db, 'per_a', 'pet-a', 'live2d', models.buildVersionA, models.artifactA)
      })
      expect(() =>
        ctx.db
          .prepare("update persona_versions set persona_json = '{\"changed\":true}' where id = 'per_a'")
          .run()
      ).toThrow(/PERSONA_VERSION_IMMUTABLE/)
      expect(() => ctx.db.prepare("delete from persona_versions where id = 'per_a'").run()).toThrow(
        /PERSONA_VERSION_IMMUTABLE/
      )
    } finally {
      ctx.db.close()
    }
  })
})

describe('pet migration', () => {
  it('preserves existing event rows and enables pet-scoped events', () => {
    const root = mkdtempSync(join(tmpdir(), 'agent2live-pet-migration-'))
    let db: Database.Database | null = null
    try {
      for (const name of readdirSync(migrations)) {
        if (/^\d{4}_.+\.sql$/.test(name) && name <= '0026_extension_columns.sql') {
          copyFileSync(join(migrations, name), join(root, name))
        }
      }
      db = openDatabase(join(root, 'app.sqlite'))
      migrate(db, root)
      db.prepare(
        `insert into event_log
         (type, scope_kind, scope_id, payload_json, request_id, trace_id, created_at)
         values ('project.created', 'project', 'artp_old', '{"ok":true}', null, null, 1)`
      ).run()
      const before = db.prepare('select seq, payload_json from event_log').get() as {
        seq: number
        payload_json: string
      }

      copyFileSync(join(migrations, '0027_pet_core.sql'), join(root, '0027_pet_core.sql'))
      migrate(db, root)

      expect(db.prepare('select seq, payload_json from event_log').get()).toEqual(before)
      const petEvent = new EventStore(db).append({
        type: 'pet.created',
        scopeKind: 'pet',
        scopeId: 'pet-a',
        payload: { petId: 'pet-a' }
      })
      expect(petEvent.seq).toBe(before.seq + 1)
      expect(petEvent.scopeKind).toBe('pet')
    } finally {
      db?.close()
      rmSync(root, { recursive: true, force: true })
    }
  })
})
