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

function seedCharacter(db: Database.Database, id = 'chr_01J00000000000000000000000'): void {
  db.prepare(
    `insert or ignore into characters
     (id, title, summary, active_brief_version_id, created_at, updated_at, row_version)
     values (?, '紫苑', null, null, 1, 1, 1)`
  ).run(id)
}

function insertPet(
  db: Database.Database,
  id: string,
  options: { enabled: number; characterId?: string }
): void {
  const characterId = options.characterId ?? 'chr_01J00000000000000000000000'
  seedCharacter(db, characterId)
  db.prepare(
    `insert into pets
     (id, name, character_id, active_model_id, avatar_asset_id, window_config_json,
      enabled, last_started_at, deleted_at, created_at, updated_at, row_version)
     values (?, ?, ?, null, null, ?, ?, null, null, 1, 1, 1)`
  ).run(
    id,
    id === 'pet-a' ? '紫苑' : '白芷',
    characterId,
    JSON.stringify({ x: 20, y: 30, displayId: 1, scale: 1, clickThrough: false }),
    options.enabled
  )
}

function insertArtifact(db: Database.Database, id: string): void {
  db.prepare(
    `insert into model_artifacts
     (id, source_kind, source_id, model_build_id, bundle_id, entry, content_digest,
      moc_version, cubism_core_version, runtime_version, capabilities_json,
      handed_off_at, handoff_target)
     values (?, 'model_build', ?, ?, ?, 'model.json', ?, 4, '4.2', '1.0', '{}', null, null)`
  ).run(id, `bld_${id}`, `bld_${id}`, `bnd_${id}`, '0'.repeat(64))
}

function insertPersona(db: Database.Database, id: string, petId: string, artifactId: string): void {
  db.prepare(
    `insert into persona_versions
     (id, pet_id, model_artifact_id, character_brief_version_id, overrides_json,
      persona_json, prompt_hash, created_at)
     values (?, ?, ?, 'cbv_test', '{}', '{}', ?, 1)`
  ).run(id, petId, artifactId, '1'.repeat(64))
}

function insertMemorySpace(db: Database.Database, id: string, petId: string, artifactId: string): void {
  db.prepare(
    `insert into memory_spaces
     (id, pet_id, model_artifact_id, namespace, created_at, row_version)
     values (?, ?, ?, 'character', 1, 1)`
  ).run(id, petId, artifactId)
}

function insertBinding(
  db: Database.Database,
  id: string,
  petId: string,
  artifactId: string,
  personaId: string,
  memorySpaceId: string
): void {
  db.prepare(
    `insert into runtime_bindings
     (id, pet_id, model_artifact_id, persona_version_id, motion_map_json,
      provider_connection_id, memory_space_id, chat_mode, updated_at, row_version)
     values (?, ?, ?, ?, '{}', null, ?, 'direct', 1, 1)`
  ).run(id, petId, artifactId, personaId, memorySpaceId)
}

function seedStandalonePetParents(db: Database.Database): void {
  db.pragma('foreign_keys = OFF')
  try {
    insertArtifact(db, 'mdl_a')
    insertArtifact(db, 'mdl_b')
    insertArtifact(db, 'mdl_unbound')
    insertPersona(db, 'per_a', 'pet-a', 'mdl_a')
    insertPersona(db, 'per_b', 'pet-b', 'mdl_b')
    insertMemorySpace(db, 'msp_a', 'pet-a', 'mdl_a')
    insertMemorySpace(db, 'msp_b', 'pet-b', 'mdl_b')
    insertBinding(db, 'rtb_a', 'pet-a', 'mdl_a', 'per_a', 'msp_a')
    insertBinding(db, 'rtb_b', 'pet-b', 'mdl_b', 'per_b', 'msp_b')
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
             (id, pet_id, model_artifact_id, persona_version_id, motion_map_json,
              provider_connection_id, memory_space_id, chat_mode, updated_at, row_version)
             values ('rtb_bad', 'pet-a', 'mdl_missing', 'per_missing', '{}', null,
                     'msp_missing', 'direct', 1, 1)`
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

  it('requires the active model to belong to a binding owned by the same pet', () => {
    const ctx = createTestDatabase()
    try {
      insertPet(ctx.db, 'pet-a', { enabled: 0 })
      insertPet(ctx.db, 'pet-b', { enabled: 0 })
      seedStandalonePetParents(ctx.db)

      expect(() =>
        ctx.db.prepare('update pets set active_model_id = ? where id = ?').run('mdl_a', 'pet-a')
      ).not.toThrow()
      ctx.db.pragma('foreign_keys = OFF')
      try {
        insertArtifact(ctx.db, 'mdl_c')
        insertArtifact(ctx.db, 'mdl_d')
        insertBinding(ctx.db, 'rtb_c', 'pet-a', 'mdl_c', 'per_a', 'msp_a')
        insertBinding(ctx.db, 'rtb_d', 'pet-a', 'mdl_d', 'per_a', 'msp_a')
      } finally {
        ctx.db.pragma('foreign_keys = ON')
      }
      expect(() =>
        ctx.db.prepare('update runtime_bindings set model_artifact_id = ? where id = ?').run('mdl_c', 'rtb_a')
      ).toThrow(/PET_ACTIVE_MODEL_BINDING_MISMATCH/)
      expect(() =>
        ctx.db.prepare('update runtime_bindings set model_artifact_id = ? where id = ?').run('mdl_b', 'rtb_d')
      ).not.toThrow()
      expect(() => ctx.db.prepare('delete from runtime_bindings where id = ?').run('rtb_c')).not.toThrow()
      expect(() =>
        ctx.db.prepare('update pets set active_model_id = ? where id = ?').run('mdl_unbound', 'pet-b')
      ).toThrow(/PET_ACTIVE_MODEL_BINDING_MISMATCH/)
      expect(() =>
        ctx.db.prepare('update pets set active_model_id = ? where id = ?').run('mdl_a', 'pet-b')
      ).toThrow(/PET_ACTIVE_MODEL_BINDING_MISMATCH/)
      expect(() => ctx.db.prepare('delete from runtime_bindings where id = ?').run('rtb_a')).toThrow(
        /PET_ACTIVE_MODEL_BINDING_MISMATCH/
      )
    } finally {
      ctx.db.close()
    }
  })
})

describe('pet persona snapshot', () => {
  it('keeps persona snapshots immutable', () => {
    const ctx = createTestDatabase()
    try {
      insertPet(ctx.db, 'pet-a', { enabled: 0 })
      seedStandalonePetParents(ctx.db)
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
