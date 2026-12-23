import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { openDatabase } from '../../src/platform/db/client'
import { migrate } from '../../src/platform/db/migrate'

const migrationsDir = fileURLToPath(new URL('../../migrations', import.meta.url))

const tsxBin = fileURLToPath(new URL('../../../../node_modules/.bin/tsx', import.meta.url))

const providerScript = fileURLToPath(new URL('../provider-connection-conversion.ts', import.meta.url))

const generationScript = fileURLToPath(new URL('../generation-conversion.ts', import.meta.url))

const cleanups: string[] = []

afterEach(() => {
  for (const dir of cleanups.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** 构造只迁移到 0048 的旧副本库：0049/0050 新增的列在迁移前还不存在。 */
function legacyCopy(): string {
  const dataDir = mkdtempSync(join(tmpdir(), 'agent2live-conversion-cli-'))
  cleanups.push(dataDir)
  const legacyMigrations = mkdtempSync(join(tmpdir(), 'agent2live-legacy-migrations-'))
  cleanups.push(legacyMigrations)
  for (const name of readdirSync(migrationsDir)) {
    if (name < '0049_') copyFileSync(join(migrationsDir, name), join(legacyMigrations, name))
  }
  const db = openDatabase(join(dataDir, 'app.sqlite'))
  migrate(db, legacyMigrations)
  db.close()
  return dataDir
}

function runCli(script: string, dataDir: string): Record<string, unknown> {
  const stdout = execFileSync(tsxBin, [script, dataDir], { encoding: 'utf8' })
  return JSON.parse(stdout) as Record<string, unknown>
}

function columnNames(dataDir: string, table: string): string[] {
  const db = openDatabase(join(dataDir, 'app.sqlite'))
  try {
    return (db.prepare(`pragma table_info(${table})`).all() as Array<{ name: string }>).map(
      (column) => column.name
    )
  } finally {
    db.close()
  }
}

describe('conversion CLIs on an unmigrated copy', () => {
  it('migrates a pre-0049 copy before the provider connection preflight', () => {
    const dataDir = legacyCopy()
    const report = runCli(providerScript, dataDir)
    expect(report).toMatchObject({ mode: 'preflight', connections: 0, skipped: [] })
    expect(columnNames(dataDir, 'provider_connections')).toContain('preset_id')
  })

  it('migrates a pre-0050 copy before the generation preflight', () => {
    const dataDir = legacyCopy()
    const report = runCli(generationScript, dataDir)
    expect(report).toMatchObject({ mode: 'preflight' })
    expect(columnNames(dataDir, 'generation_jobs')).toContain('legacy_request_hash')
  })
})
