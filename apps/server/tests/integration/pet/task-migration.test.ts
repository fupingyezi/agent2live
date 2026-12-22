import type Database from 'better-sqlite3'
import { copyFileSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { openDatabase } from '../../../src/platform/db/client'
import { migrate } from '../../../src/platform/db/migrate'

const migrations = fileURLToPath(new URL('../../../migrations', import.meta.url))

function seedLegacyExternalTasks(db: Database.Database): void {
  db.prepare(
    `insert into external_task_sources (source, last_sync_at, available, reason_code, row_version)
     values ('claude', 100, 1, 'LEGACY', 2)`
  ).run()
  db.prepare(
    `insert into external_tasks
     (id, source, external_run_id, event_id, project_label, activity_label, status,
      started_at, updated_at, duration_ms, first_seen_at, last_event_at, completed_at, row_version)
     values ('extt_legacy', 'claude', 'run_legacy', 'evt_legacy', 'project', '编辑', 'working',
             1, 2, 1, 1, 2, null, 1)`
  ).run()
  db.prepare(
    `insert into external_task_events (source, event_id, external_run_id, received_at)
     values ('claude', 'evt_legacy', 'run_legacy', 2)`
  ).run()
}

describe('external task hook migration', () => {
  it('resets legacy projections and seeds disabled source rows', () => {
    const root = mkdtempSync(join(tmpdir(), 'agent2live-task-migration-'))
    let db: Database.Database | null = null
    try {
      for (const name of readdirSync(migrations)) {
        if (/^\d{4}_.+\.sql$/.test(name) && name < '0047_external_task_hooks.sql') {
          copyFileSync(join(migrations, name), join(root, name))
        }
      }
      db = openDatabase(join(root, 'app.sqlite'))
      migrate(db, root)
      seedLegacyExternalTasks(db)

      copyFileSync(
        join(migrations, '0047_external_task_hooks.sql'),
        join(root, '0047_external_task_hooks.sql')
      )
      expect(migrate(db, root).applied).toEqual(['0047_external_task_hooks'])

      expect(db.prepare('select count(*) as count from external_tasks').get()).toEqual({ count: 0 })
      expect(db.prepare('select count(*) as count from external_task_events').get()).toEqual({ count: 0 })
      expect(
        db
          .prepare(
            'select source, enabled, installation_id, config_state, ever_seen, last_sync_at from external_task_sources order by source'
          )
          .all()
      ).toEqual([
        {
          source: 'claude',
          enabled: 0,
          installation_id: null,
          config_state: 'not_installed',
          ever_seen: 0,
          last_sync_at: null
        },
        {
          source: 'codex',
          enabled: 0,
          installation_id: null,
          config_state: 'not_installed',
          ever_seen: 0,
          last_sync_at: null
        }
      ])
      expect(() =>
        db!
          .prepare(`update external_task_sources set config_state = 'installed' where source = 'claude'`)
          .run()
      ).toThrow()
      expect(
        db!
          .prepare(
            `update external_task_sources
             set installation_id = 'ins_1', config_state = 'installed', enabled = 1
             where source = 'claude'`
          )
          .run().changes
      ).toBe(1)
      expect(migrate(db, root).applied).toEqual([])
    } finally {
      db?.close()
      rmSync(root, { recursive: true, force: true })
    }
  })
})
