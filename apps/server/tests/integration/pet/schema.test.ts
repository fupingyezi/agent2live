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
