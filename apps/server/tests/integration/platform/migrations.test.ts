import { afterEach, describe, expect, it } from 'vitest'
import Database from 'better-sqlite3'
import { newId } from '@agent2live/contracts'
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase } from '../../../src/platform/db/client'
import { migrate } from '../../../src/platform/db/migrate'
import { fileURLToPath } from 'node:url'
import { createTestApp, createTestDatabase, type TestApp } from '../../helpers/app'
import { png } from '../../helpers/files'
import { seedLive2DM0, type Live2DM0Seed } from '../../helpers/seed-live2d-m0'

const migrations = fileURLToPath(new URL('../../../migrations', import.meta.url))

const EXPECTED_MIGRATIONS = [
  '0001_init',
  '0002_core_domain',
  '0003_prompt_art',
  '0004_backups',
  '0005_normalize_seedream_base_url',
  '0006_generation_failure_diagnostics',
  '0007_repair_stuck_generating_projects',
  '0008_agent_runtime',
  '0009_live2d_documents',
  '0010_agent_sandbox_runs',
  '0011_agent_orchestration',
  '0012_agent_approval_proofs',
  '0013_agent_skills',
  '0014_agent_persistence',
  '0015_tool_sources',
  '0016_agent_run_inputs',
  '0017_skill_approval_audit',
  '0018_live2d_preparation',
  '0019_live2d_layers',
  '0020_agent_session_state',
  '0021_agent_session_memory',
  '0022_agent_multi_session',
  '0023_extensions',
  '0024_external_agents',
  '0025_permissions',
  '0026_extension_columns',
  '0027_pet_core',
  '0028_model_artifact_sources',
  '0029_pet_model_imports',
  '0030_pet_launch_cas',
  '0031_pet_launch_result',
  '0032_pet_memory',
  '0033_external_tasks',
  '0034_remove_agent_approval_proofs',
  '0035_agent_tool_diagnostics',
  '0036_provider_invocation_cache',
  '0037_pet_model_update',
  '0038_rename_agent_session_entrypoint',
  '0039_rename_skill_approval_trigger',
  '0040_live2d_edit_run_results',
  '0041_remove_agent_child_results',
  '0042_purge_legacy_agent_events',
  '0043_agent_tool_settings',
  '0044_user_tasks',
  '0045_pet_memory_revisions',
  '0046_web',
  '0047_external_task_hooks',
  '0048_live2d_facial_expressions',
  '0049_provider_connection_preset',
  '0050_generation_request_legacy_hash',
  '0051_agent_approval_review',
  '0052_single_live2d_project'
] as const

let db: Database.Database | null = null

afterEach(() => {
  db?.close()
  db = null
})

function fresh() {
  const dir = mkdtempSync(join(tmpdir(), 'agent2live-p1-'))
  db = openDatabase(join(dir, 'app.sqlite'))
  migrate(db, migrations)
  return db
}

function seedAgentRun(
  database: Database.Database,
  runId: string,
  scopeId = 'artp_01J00000000000000000000000'
) {
  const sessionId = `${runId}_session`
  database.prepare('insert into agent_sessions (id, created_at) values (?, 1)').run(sessionId)
  database
    .prepare(
      `insert into agent_runs
       (id, session_id, definition_id, definition_version, scope_kind, scope_id, status,
        input_hash, context_json, idempotency_key, created_at)
       values (?, ?, 'test.agent', '1.0.0', 'artProject', ?, 'completed', ?, '{}', ?, 1)`
    )
    .run(runId, sessionId, scopeId, 'd'.repeat(64), runId)
}

describe('Phase 1 migrations', () => {
  it('applies migrations in version order', () => {
    const database = fresh()
    const names = (
      database.prepare('select version from schema_migrations order by version').all() as Array<{
        version: string
      }>
    ).map((row) => row.version)
    expect(names).toEqual(EXPECTED_MIGRATIONS)
    expect(database.pragma('foreign_keys', { simple: true })).toBe(1)
    expect(migrate(database, migrations).applied).toEqual([])
  })
  it('migrates MCP sources and tools to the extension vocabulary', () => {
    const database = fresh()
    const tables = (
      database
        .prepare(
          `select name from sqlite_master
           where type = 'table' and name in (
             'mcp_servers', 'mcp_tools', 'custom_tools', 'custom_tool_versions',
             'pet_extension_settings', 'external_agents', 'permission_policies'
           )
           order by name`
        )
        .all() as Array<{ name: string }>
    ).map((row) => row.name)
    expect(tables).toEqual([
      'custom_tool_versions',
      'custom_tools',
      'external_agents',
      'mcp_servers',
      'mcp_tools',
      'permission_policies',
      'pet_extension_settings'
    ])
    expect(database.prepare("select name from sqlite_master where name = 'tool_sources'").get()).toBe(
      undefined
    )
    expect(database.prepare("select name from sqlite_master where name = 'tool_definitions'").get()).toBe(
      undefined
    )
    expect(
      database.prepare('select capability, decision from permission_policies order by capability').all()
    ).toHaveLength(6)
    expect(
      database
        .prepare(
          "select name from pragma_table_info('agent_skills') where name in ('source','included_in_pet')"
        )
        .all()
    ).toEqual([{ name: 'source' }, { name: 'included_in_pet' }])
  })
  it('preserves existing MCP data during the 0023 migration', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent2live-migration-0023-'))
    const oldMigrations = join(dir, 'migrations')
    mkdirSync(oldMigrations)
    for (const name of readdirSync(migrations).filter((name) => name <= '0022_agent_multi_session.sql')) {
      copyFileSync(join(migrations, name), join(oldMigrations, name))
    }
    const database = openDatabase(join(dir, 'old.sqlite'))
    migrate(database, oldMigrations)
    database
      .prepare(
        `insert into tool_sources (id, kind, config_json, status, created_at, updated_at)
         values ('filesystem', 'mcp-stdio', ?, 'healthy', 1, 2)`
      )
      .run(JSON.stringify({ command: 'node', args: ['server.js'], env: {} }))
    database
      .prepare(
        `insert into tool_definitions
         (id, source_id, tool_name, model_name, schema_hash, approved_schema_hash, risk, status, created_at, updated_at)
         values (?, 'filesystem', 'read_file', 'mcp.filesystem.read_file@1', ?, ?, 'read', 'approved', 1, 2)`
      )
      .run(`tsrc_${'0'.repeat(26)}`, 'a'.repeat(64), 'a'.repeat(64))
    for (const name of readdirSync(migrations).filter(
      (name) => name >= '0023_extensions.sql' && name <= '0025_permissions.sql'
    )) {
      copyFileSync(join(migrations, name), join(oldMigrations, name))
    }
    expect(migrate(database, oldMigrations).applied).toEqual([
      '0023_extensions',
      '0024_external_agents',
      '0025_permissions'
    ])
    expect(
      database
        .prepare(
          `select s.id, s.transport, s.source, s.connection_status,
                  t.id as tool_id, t.name
           from mcp_servers s join mcp_tools t on t.server_id = s.id`
        )
        .get()
    ).toEqual({
      id: 'filesystem',
      transport: 'stdio',
      source: 'custom',
      connection_status: 'connected',
      tool_id: `tsrc_${'0'.repeat(26)}`,
      name: 'read_file'
    })
    database.close()
  })
  it('adds skill lifecycle and agent control channels to databases at the previous schema', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent2live-migration-0026-'))
    const oldMigrations = join(dir, 'migrations')
    mkdirSync(oldMigrations)
    for (const name of readdirSync(migrations).filter((name) => name <= '0025_permissions.sql')) {
      copyFileSync(join(migrations, name), join(oldMigrations, name))
    }
    const database = openDatabase(join(dir, 'old.sqlite'))
    db = database
    migrate(database, oldMigrations)
    database
      .prepare(
        `insert into agent_skills (id, version, hash, manifest_json, status, created_at)
         values ('layer-helper', '1.0.0', ?, '{}', 'active', 1)`
      )
      .run('a'.repeat(64))
    expect(migrate(database, migrations).applied).toEqual(
      EXPECTED_MIGRATIONS.slice(EXPECTED_MIGRATIONS.indexOf('0026_extension_columns'))
    )
    expect(database.prepare("select lifecycle from agent_skills where id = 'layer-helper'").get()).toEqual({
      lifecycle: 'active'
    })
    expect(
      database.prepare("select control_channels_json from external_agents where app = 'claude'").get()
    ).toEqual({ control_channels_json: '[]' })
  })

  it('enforces one active draft and one fork child', () => {
    const database = fresh()
    database
      .prepare('insert into characters (id,title,created_at,updated_at,row_version) values (?,?,?,?,1)')
      .run('chr_01J00000000000000000000000', 'A', 1, 1)
    database
      .prepare(
        'insert into art_projects (id,character_id,title,stage,created_at,updated_at,row_version) values (?,?,?,?,?,?,1)'
      )
      .run('artp_01J00000000000000000000000', 'chr_01J00000000000000000000000', 'main', 'idea_draft', 1, 1)
    database
      .prepare(
        'insert into art_projects (id,character_id,title,stage,created_at,updated_at,row_version) values (?,?,?,?,?,?,1)'
      )
      .run('artp_01J00000000000000000000001', 'chr_01J00000000000000000000000', 'parent', 'idea_draft', 1, 1)
    const insert = database.prepare(
      'insert into prompt_drafts (id,art_project_id,revision,status,state_json,content_hash,created_at,updated_at,row_version) values (?,?,?,?,?,?,?,?,1)'
    )
    insert.run(
      'pd_01J00000000000000000000000',
      'artp_01J00000000000000000000000',
      1,
      'active',
      '{}',
      'a'.repeat(64),
      1,
      1
    )
    expect(() =>
      insert.run(
        'pd_01J00000000000000000000001',
        'artp_01J00000000000000000000000',
        2,
        'active',
        '{}',
        'b'.repeat(64),
        1,
        1
      )
    ).toThrow(/UNIQUE/i)
    const fork = database.prepare(
      'insert into project_forks (id,child_project_id,parent_project_id,root_project_id,source_kind,source_version_id,source_hash,branch_label,status,created_at) values (?,?,?,?,?,?,?,?,?,?)'
    )
    fork.run(
      'frk_01J00000000000000000000000',
      'artp_01J00000000000000000000000',
      'artp_01J00000000000000000000001',
      'artp_01J00000000000000000000001',
      'prompt_version',
      'pv_x',
      'a'.repeat(64),
      'x',
      'active',
      1
    )
    expect(() =>
      fork.run(
        'frk_01J00000000000000000000001',
        'artp_01J00000000000000000000000',
        'artp_01J00000000000000000000001',
        'artp_01J00000000000000000000001',
        'prompt_version',
        'pv_x',
        'a'.repeat(64),
        'x',
        'active',
        1
      )
    ).toThrow(/UNIQUE/i)
  })

  it('rejects updates and deletes of committed versions', () => {
    const database = fresh()
    database
      .prepare('insert into characters (id,title,created_at,updated_at,row_version) values (?,?,?,?,1)')
      .run('chr_01J00000000000000000000000', 'A', 1, 1)
    database
      .prepare(
        'insert into art_projects (id,character_id,title,stage,created_at,updated_at,row_version) values (?,?,?,?,?,?,1)'
      )
      .run('artp_01J00000000000000000000000', 'chr_01J00000000000000000000000', 'main', 'idea_draft', 1, 1)
    database
      .prepare(
        'insert into prompt_drafts (id,art_project_id,revision,status,state_json,content_hash,created_at,updated_at,row_version) values (?,?,?,?,?,?,?,?,1)'
      )
      .run(
        'pd_01J00000000000000000000000',
        'artp_01J00000000000000000000000',
        1,
        'active',
        '{}',
        'a'.repeat(64),
        1,
        1
      )
    database
      .prepare(
        'insert into prompt_input_submissions (id,art_project_id,draft_id,revision,requirements_json,created_at,row_version) values (?,?,?,?,?,?,1)'
      )
      .run(
        'pin_01J00000000000000000000000',
        'artp_01J00000000000000000000000',
        'pd_01J00000000000000000000000',
        1,
        '[]',
        1
      )
    database
      .prepare(
        'insert into prompt_versions (id,art_project_id,input_submission_id,content_json,content_hash,version_number,created_at) values (?,?,?,?,?,?,?)'
      )
      .run(
        'pv_01J00000000000000000000000',
        'artp_01J00000000000000000000000',
        'pin_01J00000000000000000000000',
        '{}',
        'a'.repeat(64),
        1,
        1
      )
    expect(() =>
      database
        .prepare('update prompt_versions set content_hash = ? where id = ?')
        .run('b'.repeat(64), 'pv_01J00000000000000000000000')
    ).toThrow(/PROMPT_VERSION_IMMUTABLE/i)
    expect(() =>
      database.prepare('delete from prompt_versions where id = ?').run('pv_01J00000000000000000000000')
    ).toThrow(/PROMPT_VERSION_IMMUTABLE/i)
  })

  it('keeps character brief versions immutable and validates the active pointer', () => {
    const database = fresh()
    database
      .prepare('insert into characters (id,title,created_at,updated_at,row_version) values (?,?,?,?,1)')
      .run('chr_01J00000000000000000000000', 'A', 1, 1)
    database
      .prepare('insert into characters (id,title,created_at,updated_at,row_version) values (?,?,?,?,1)')
      .run('chr_01J00000000000000000000001', 'B', 1, 1)
    database
      .prepare(
        'insert into character_brief_versions (id,character_id,parent_version_id,schema_version,content_json,content_hash,source_kind,created_at) values (?,?,?,?,?,?,?,?)'
      )
      .run(
        'cbv_01J00000000000000000000000',
        'chr_01J00000000000000000000000',
        null,
        'character-brief/1',
        '{}',
        'a'.repeat(64),
        'user',
        1
      )
    database
      .prepare('update characters set active_brief_version_id = ? where id = ?')
      .run('cbv_01J00000000000000000000000', 'chr_01J00000000000000000000000')
    expect(() =>
      database
        .prepare('update characters set active_brief_version_id = ? where id = ?')
        .run('cbv_01J00000000000000000000000', 'chr_01J00000000000000000000001')
    ).toThrow(/ACTIVE_BRIEF_CHARACTER_MISMATCH/i)
    expect(() =>
      database
        .prepare('update character_brief_versions set content_hash = ? where id = ?')
        .run('b'.repeat(64), 'cbv_01J00000000000000000000000')
    ).toThrow(/CHARACTER_BRIEF_IMMUTABLE/i)
    expect(() =>
      database
        .prepare('delete from character_brief_versions where id = ?')
        .run('cbv_01J00000000000000000000000')
    ).toThrow(/CHARACTER_BRIEF_IMMUTABLE/i)
  })

  it('stores ordered prompt references without a primary field', () => {
    const database = fresh()
    for (const id of ['ast_01J00000000000000000000000', 'ast_01J00000000000000000000001']) {
      database
        .prepare(
          'insert into assets (id,sha256,media_type,byte_size,storage_key,metadata_json,created_at) values (?,?,?,?,?,?,?)'
        )
        .run(id, id.slice(-1).repeat(64), 'image/png', 1, `blobs/${id}`, '{}', 1)
    }
    expect(
      (database.pragma('table_info(asset_links)') as Array<{ name: string }>).map((row) => row.name)
    ).not.toContain('is_primary')
    const insert = database.prepare(
      'insert into asset_links (id,asset_id,owner_type,owner_id,role,weight,sort_order,created_at) values (?,?,?,?,?,?,?,?)'
    )
    insert.run(
      'lnk_01J00000000000000000000000',
      'ast_01J00000000000000000000000',
      'prompt_version',
      'pv_01J00000000000000000000000',
      'identity_reference',
      1,
      0,
      1
    )
    insert.run(
      'lnk_01J00000000000000000000001',
      'ast_01J00000000000000000000001',
      'prompt_version',
      'pv_01J00000000000000000000000',
      'style_reference',
      1,
      1,
      1
    )
    expect(() =>
      insert.run(
        'lnk_01J00000000000000000000002',
        'ast_01J00000000000000000000001',
        'prompt_version',
        'pv_01J00000000000000000000000',
        'style_reference',
        1,
        0,
        1
      )
    ).toThrow(/UNIQUE/i)
    expect(() =>
      insert.run(
        'lnk_01J00000000000000000000003',
        'ast_01J00000000000000000000000',
        'prompt_version',
        'pv_01J00000000000000000000000',
        'other',
        1,
        1,
        1
      )
    ).toThrow(/UNIQUE/i)
    expect(() =>
      insert.run(
        'lnk_01J00000000000000000000004',
        'ast_01J00000000000000000000000',
        'art_version',
        'artv_01J00000000000000000000000',
        'other',
        1,
        0,
        1
      )
    ).toThrow(/CHECK/i)
    expect(() =>
      database
        .prepare('update asset_links set weight = 0.5 where id = ?')
        .run('lnk_01J00000000000000000000000')
    ).toThrow(/PROMPT_VERSION_IMMUTABLE/i)
    expect(() =>
      database.prepare('delete from asset_links where id = ?').run('lnk_01J00000000000000000000000')
    ).toThrow(/PROMPT_VERSION_IMMUTABLE/i)
  })

  it('requires an artwork and a source-consistent generation job on art versions', () => {
    const database = fresh()
    database
      .prepare('insert into characters (id,title,created_at,updated_at,row_version) values (?,?,?,?,1)')
      .run('chr_01J00000000000000000000000', 'A', 1, 1)
    database
      .prepare(
        'insert into art_projects (id,character_id,title,stage,created_at,updated_at,row_version) values (?,?,?,?,?,?,1)'
      )
      .run('artp_01J00000000000000000000000', 'chr_01J00000000000000000000000', 'main', 'idea_draft', 1, 1)
    database
      .prepare(
        'insert into prompt_drafts (id,art_project_id,revision,status,state_json,content_hash,created_at,updated_at,row_version) values (?,?,?,?,?,?,?,?,1)'
      )
      .run(
        'pd_01J00000000000000000000000',
        'artp_01J00000000000000000000000',
        1,
        'active',
        '{}',
        'a'.repeat(64),
        1,
        1
      )
    database
      .prepare(
        'insert into prompt_input_submissions (id,art_project_id,draft_id,revision,requirements_json,created_at,row_version) values (?,?,?,?,?,?,1)'
      )
      .run(
        'pin_01J00000000000000000000000',
        'artp_01J00000000000000000000000',
        'pd_01J00000000000000000000000',
        1,
        '[]',
        1
      )
    database
      .prepare(
        'insert into prompt_versions (id,art_project_id,input_submission_id,content_json,content_hash,version_number,created_at) values (?,?,?,?,?,?,?)'
      )
      .run(
        'pv_01J00000000000000000000000',
        'artp_01J00000000000000000000000',
        'pin_01J00000000000000000000000',
        '{}',
        'a'.repeat(64),
        1,
        1
      )
    for (const id of ['ast_01J00000000000000000000000', 'ast_01J00000000000000000000001']) {
      database
        .prepare(
          'insert into assets (id,sha256,media_type,byte_size,storage_key,metadata_json,created_at) values (?,?,?,?,?,?,?)'
        )
        .run(id, id.slice(-1).repeat(64), 'image/png', 1, `blobs/${id}`, '{}', 1)
    }
    seedAgentRun(database, 'arun_01J00000000000000000000000')
    database
      .prepare(
        `insert into generation_jobs
         (id,art_project_id,prompt_version_id,request_json,request_hash,agent_run_id,
          status,attempts,updated_at,created_at)
         values (?,?,?,?,?,?,'succeeded',1,1,1)`
      )
      .run(
        'gen_01J00000000000000000000000',
        'artp_01J00000000000000000000000',
        'pv_01J00000000000000000000000',
        '{}',
        'c'.repeat(64),
        'arun_01J00000000000000000000000'
      )
    const insert = database.prepare(
      `insert into art_versions
       (id,art_project_id,prompt_version_id,artwork_asset_id,generation_job_id,source_kind,source_json,
        validation_json,canvas_transform_json,content_hash,version_number,created_at)
       values (?,?,?,?,?,?,?,?,?,?,?,?)`
    )
    expect(() =>
      insert.run(
        'artv_01J00000000000000000000000',
        'artp_01J00000000000000000000000',
        'pv_01J00000000000000000000000',
        'ast_01J00000000000000000000000',
        null,
        'generated',
        '{}',
        '{}',
        '{}',
        'd'.repeat(64),
        1,
        1
      )
    ).toThrow(/CHECK/i)
    const row = [
      'artp_01J00000000000000000000000',
      'pv_01J00000000000000000000000',
      'ast_01J00000000000000000000000',
      null,
      'manual_upload',
      '{}',
      '{}',
      '{}',
      'd'.repeat(64),
      1,
      1
    ] as const
    insert.run('artv_01J00000000000000000000000', ...row)
    expect(() =>
      database
        .prepare('update art_versions set artwork_asset_id = ? where id = ?')
        .run('ast_01J00000000000000000000001', 'artv_01J00000000000000000000000')
    ).toThrow(/ART_VERSION_IMMUTABLE/i)
    expect(() =>
      database.prepare('delete from art_versions where id = ?').run('artv_01J00000000000000000000000')
    ).toThrow(/ART_VERSION_IMMUTABLE/i)
    insert.run(
      'artv_01J00000000000000000000001',
      'artp_01J00000000000000000000000',
      'pv_01J00000000000000000000000',
      'ast_01J00000000000000000000000',
      'gen_01J00000000000000000000000',
      'generated',
      '{}',
      '{}',
      '{}',
      'e'.repeat(64),
      2,
      1
    )
  })

  it('enforces prompt draft hashes, same-project refs, and version numbers', () => {
    const database = fresh()
    database
      .prepare('insert into characters (id,title,created_at,updated_at,row_version) values (?,?,?,?,1)')
      .run('chr_01J00000000000000000000000', 'A', 1, 1)
    for (const projectId of ['artp_01J00000000000000000000000', 'artp_01J00000000000000000000001']) {
      database
        .prepare(
          'insert into art_projects (id,character_id,title,stage,created_at,updated_at,row_version) values (?,?,?,?,?,?,1)'
        )
        .run(projectId, 'chr_01J00000000000000000000000', projectId, 'idea_draft', 1, 1)
    }
    const draft = database.prepare(
      'insert into prompt_drafts (id,art_project_id,revision,status,state_json,content_hash,created_at,updated_at,row_version) values (?,?,?,?,?,?,?,?,1)'
    )
    draft.run(
      'pd_01J00000000000000000000000',
      'artp_01J00000000000000000000000',
      1,
      'active',
      '{}',
      'a'.repeat(64),
      1,
      1
    )
    draft.run(
      'pd_01J00000000000000000000001',
      'artp_01J00000000000000000000001',
      1,
      'active',
      '{}',
      'b'.repeat(64),
      1,
      1
    )
    expect(() =>
      database
        .prepare(
          'insert into prompt_drafts (id,art_project_id,revision,status,state_json,content_hash,created_at,updated_at,row_version) values (?,?,?,?,?,?,?,?,1)'
        )
        .run('pd_bad', 'artp_01J00000000000000000000000', 2, 'committed', '{}', '', 1, 1)
    ).toThrow()

    database
      .prepare(
        'insert into prompt_input_submissions (id,art_project_id,draft_id,revision,requirements_json,created_at,row_version) values (?,?,?,?,?,?,1)'
      )
      .run(
        'pin_01J00000000000000000000000',
        'artp_01J00000000000000000000000',
        'pd_01J00000000000000000000000',
        1,
        '[]',
        1
      )
    database
      .prepare(
        'insert into prompt_input_submissions (id,art_project_id,draft_id,revision,requirements_json,created_at,row_version) values (?,?,?,?,?,?,1)'
      )
      .run(
        'pin_01J00000000000000000000001',
        'artp_01J00000000000000000000001',
        'pd_01J00000000000000000000001',
        1,
        '[]',
        1
      )

    expect(() =>
      database
        .prepare('update prompt_drafts set input_submission_id = ? where id = ?')
        .run('pin_01J00000000000000000000001', 'pd_01J00000000000000000000000')
    ).toThrow(/PROMPT_DRAFT_INPUT_INVALID/)

    const version = database.prepare(
      'insert into prompt_versions (id,art_project_id,input_submission_id,content_json,content_hash,version_number,created_at) values (?,?,?,?,?,?,?)'
    )
    version.run(
      'pv_01J00000000000000000000000',
      'artp_01J00000000000000000000001',
      'pin_01J00000000000000000000001',
      '{}',
      'b'.repeat(64),
      1,
      1
    )
    expect(() =>
      database
        .prepare('update prompt_drafts set base_version_id = ? where id = ?')
        .run('pv_01J00000000000000000000000', 'pd_01J00000000000000000000000')
    ).toThrow(/PROMPT_DRAFT_BASE_INVALID/)
    expect(() =>
      version.run(
        'pv_01J00000000000000000000001',
        'artp_01J00000000000000000000001',
        'pin_01J00000000000000000000001',
        '{}',
        'c'.repeat(64),
        1,
        1
      )
    ).toThrow(/UNIQUE/i)
  })

  it('enforces same-character forks with a trigger', () => {
    const database = fresh()
    database
      .prepare('insert into characters (id,title,created_at,updated_at,row_version) values (?,?,?,?,1)')
      .run('chr_01J00000000000000000000000', 'A', 1, 1)
    database
      .prepare('insert into characters (id,title,created_at,updated_at,row_version) values (?,?,?,?,1)')
      .run('chr_01J00000000000000000000001', 'B', 1, 1)
    for (const [projectId, characterId] of [
      ['artp_01J00000000000000000000000', 'chr_01J00000000000000000000000'],
      ['artp_01J00000000000000000000001', 'chr_01J00000000000000000000001']
    ]) {
      database
        .prepare(
          'insert into art_projects (id,character_id,title,stage,created_at,updated_at,row_version) values (?,?,?,?,?,?,1)'
        )
        .run(projectId, characterId, projectId, 'idea_draft', 1, 1)
    }
    expect(() =>
      database
        .prepare(
          'insert into project_forks (id,child_project_id,parent_project_id,root_project_id,source_kind,source_version_id,source_hash,branch_label,status,created_at) values (?,?,?,?,?,?,?,?,?,?)'
        )
        .run(
          'frk_01J00000000000000000000000',
          'artp_01J00000000000000000000001',
          'artp_01J00000000000000000000000',
          'artp_01J00000000000000000000000',
          'prompt_version',
          'pv_x',
          'a'.repeat(64),
          'x',
          'active',
          1
        )
    ).toThrow(/CHARACTER/i)
  })
})

describe('agent orchestration migration', () => {
  it('backfills parent, depth and workflow columns on databases migrated before 0011', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent2live-p1-legacy-'))
    const legacyDir = join(dir, 'migrations')
    mkdirSync(legacyDir)
    for (const name of readdirSync(migrations)) {
      if (/^\d{4}_[a-z0-9_]+\.sql$/.test(name) && Number(name.slice(0, 4)) <= 10) {
        copyFileSync(join(migrations, name), join(legacyDir, name))
      }
    }
    const legacy = openDatabase(join(dir, 'app.sqlite'))
    db = legacy
    migrate(legacy, legacyDir)
    legacy.prepare('insert into agent_sessions (id, created_at) values (?, ?)').run('ases_legacy', 1)
    legacy
      .prepare(
        `insert into agent_runs
         (id, session_id, parent_run_id, definition_id, definition_version, scope_kind, scope_id,
          status, input_hash, context_json, provider_connection_id, provider_model_id, idempotency_key,
          output_json, error_code, created_at, finished_at)
         values (?, ?, null, ?, ?, ?, ?, 'queued', ?, ?, null, null, ?, null, null, ?, null)`
      )
      .run(
        'arun_legacy',
        'ases_legacy',
        'prompt.reverse',
        '1.0.0',
        'artProject',
        'artp_legacy',
        'a'.repeat(64),
        JSON.stringify({ input: {}, baseHashes: {} }),
        'legacy-1',
        1
      )

    const preCleanupDir = join(dir, 'pre-cleanup-migrations')
    mkdirSync(preCleanupDir)
    for (const name of readdirSync(migrations)) {
      if (/^\d{4}_[a-z0-9_]+\.sql$/.test(name) && name <= '0041_remove_agent_child_results.sql') {
        copyFileSync(join(migrations, name), join(preCleanupDir, name))
      }
    }
    const applied = migrate(legacy, preCleanupDir).applied
    expect(applied).toContain('0011_agent_orchestration')
    expect(
      legacy
        .prepare('select parent_session_id, depth, workflow_name from agent_runs where id = ?')
        .get('arun_legacy')
    ).toEqual({ parent_session_id: null, depth: 0, workflow_name: null })

    const cleanupApplied = migrate(legacy, migrations).applied
    expect(cleanupApplied).toEqual([
      '0042_purge_legacy_agent_events',
      '0043_agent_tool_settings',
      '0044_user_tasks',
      '0045_pet_memory_revisions',
      '0046_web',
      '0047_external_task_hooks',
      '0048_live2d_facial_expressions',
      '0049_provider_connection_preset',
      '0050_generation_request_legacy_hash',
      '0051_agent_approval_review',
      '0052_single_live2d_project'
    ])
    expect(legacy.prepare('select id from agent_runs where id = ?').get('arun_legacy')).toBeUndefined()

    const objects = (
      legacy
        .prepare('select type, name from sqlite_master where type in (?, ?)')
        .all('table', 'index') as Array<{
        type: string
        name: string
      }>
    ).map((entry) => entry.name)
    expect(objects).toContain('agent_runs_parent')
    expect(objects).not.toContain('agent_child_results')
    expect(objects).not.toContain('agent_child_results_workflow')
  })
})

describe('backups migration', () => {
  it('creates the backup artifact table', () => {
    const database = fresh()
    const columns = database.prepare('pragma table_info(backups)').all() as Array<{
      name: string
      notnull: number
    }>
    expect(columns.map((column) => column.name)).toEqual([
      'id',
      'character_id',
      'job_id',
      'format_version',
      'relative_path',
      'file_size',
      'sha256',
      'created_at',
      'completed_at'
    ])
    expect(() =>
      database
        .prepare(
          `insert into backups (id, character_id, job_id, format_version, relative_path, file_size, sha256, created_at, completed_at)
       values ('bkp_x', 'chr_x', 'job_x', 1, 'backups/x.zip', 10, '${'a'.repeat(64)}', 1, 2)`
        )
        .run()
    ).toThrow()
  })
})

describe('prompt reverse migration', () => {
  it('enforces reverse result foreign keys and applied timestamp consistency', () => {
    const fixture = createTestDatabase()
    try {
      const now = fixture.clock.now()
      seedAgentRun(fixture.db, 'arun_rev_1')
      expect(() =>
        fixture.db
          .prepare(
            `insert into prompt_reverse_results
             (id, agent_run_id, art_project_id, input_submission_id, base_draft_id, base_draft_revision, base_draft_row_version,
              base_content_hash, state_json, content_hash, status, provider_invocation_id, created_at)
             values ('prv_01J00000000000000000000000', 'arun_rev_1', 'missing', 'missing', 'missing', 1, 1, ?, '{}', ?, 'ready', 'missing', ?)`
          )
          .run('a'.repeat(64), 'b'.repeat(64), now)
      ).toThrow()
    } finally {
      fixture.db.close()
    }
  })
})

describe('prompt suggestions migration', () => {
  it('rejects suggestion rows with mismatched base or resolution fields', () => {
    const database = fresh()
    const now = Date.now()
    seedAgentRun(database, 'arun_psg_01J00000000000000000000')
    const insert = database.prepare(
      `insert into prompt_suggestions
       (id, agent_run_id, base_kind, base_version_id, base_draft_id, base_draft_revision, base_draft_row_version,
        base_content_hash, operations_json, intent, status, provider_invocation_id, created_at)
       values (?, 'arun_psg_01J00000000000000000000', 'prompt_version', 'missing-version', ?, ?, ?, ?, '[]', 'test', 'proposed', 'missing', ?)`
    )
    expect(() => insert.run('psg_1', null, null, null, 'a'.repeat(64), now)).toThrow()
    expect(() => insert.run('psg_2', 'missing-draft', 1, 1, 'a'.repeat(64), now)).toThrow()
  })
})

describe('Live2D preparation migration', () => {
  async function withSeed(run: (ctx: TestApp, seed: Live2DM0Seed) => void | Promise<void>): Promise<void> {
    const ctx = await createTestApp()
    try {
      const seed = await seedLive2DM0(ctx)
      await run(ctx, seed)
    } finally {
      await ctx.close()
    }
  }

  const AUDIT_HASH = 'd'.repeat(64)

  function insertScopedRun(
    ctx: TestApp,
    options: { scopeKind?: string; scopeId: string; status?: string }
  ): string {
    const runId = newId('agentRun')
    const sessionId = newId('agentSession')
    const now = ctx.clock.now()
    const status = options.status ?? 'queued'
    ctx.db.prepare('insert into agent_sessions (id, created_at) values (?, ?)').run(sessionId, now)
    ctx.db
      .prepare(
        `insert into agent_runs
         (id, session_id, parent_run_id, definition_id, definition_version, scope_kind, scope_id,
          status, input_hash, context_json, provider_connection_id, provider_model_id, idempotency_key,
          output_json, error_code, created_at, finished_at)
         values (?, ?, null, 'live2d.preparation.audit', '1.0.0', ?, ?, ?, ?, ?, null, null, ?, null, null, ?, ?)`
      )
      .run(
        runId,
        sessionId,
        options.scopeKind ?? 'live2dDocument',
        options.scopeId,
        status,
        'a'.repeat(64),
        JSON.stringify({
          input: { documentId: options.scopeId },
          baseHashes: { live2dDocument: 'b'.repeat(64) },
          snapshotRef: null
        }),
        `idem-${runId}`,
        now,
        status === 'completed' ? now : null
      )
    return runId
  }

  function insertAudit(
    ctx: TestApp,
    seed: Live2DM0Seed,
    options: {
      id: string
      runId: string
      status?: string
      overall?: string
      reportJson?: string | null
      finishedAt?: number | null
    }
  ): void {
    const now = ctx.clock.now()
    ctx.db
      .prepare(
        `insert into live2d_suitability_audits
         (id, live2d_project_version_id, agent_run_id, subject_asset_id, input_hash,
          status, overall, report_json, created_at, finished_at)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        options.id,
        seed.live2dProjectVersionId,
        options.runId,
        seed.primaryArtworkAssetId,
        AUDIT_HASH,
        options.status ?? 'queued',
        options.overall ?? 'incomplete',
        options.reportJson ?? null,
        now,
        options.finishedAt ?? null
      )
  }

  function insertDecision(ctx: TestApp, auditId: string, decision: string, checkId: string): void {
    ctx.db
      .prepare(
        `insert into live2d_audit_decisions
         (id, audit_id, decision, check_id, reason, created_at)
         values (?, ?, ?, ?, '确认风险', ?)`
      )
      .run(newId('request'), auditId, decision, checkId, ctx.clock.now())
  }

  it('records audits scoped to the preparation document of the version', async () => {
    await withSeed((ctx, seed) => {
      const runId = insertScopedRun(ctx, { scopeId: seed.documentIds.preparation })
      insertAudit(ctx, seed, { id: 'l2da_ok', runId })
      expect(
        ctx.db
          .prepare(
            'select live2d_project_version_id, status, overall, report_json, finished_at from live2d_suitability_audits where id = ?'
          )
          .get('l2da_ok')
      ).toEqual({
        live2d_project_version_id: seed.live2dProjectVersionId,
        status: 'queued',
        overall: 'incomplete',
        report_json: null,
        finished_at: null
      })
    })
  })

  it('rejects audits whose agent run is not scoped to the preparation document', async () => {
    await withSeed((ctx, seed) => {
      const layersRun = insertScopedRun(ctx, { scopeId: seed.documentIds.layers })
      expect(() => insertAudit(ctx, seed, { id: 'l2da_layers', runId: layersRun })).toThrow(
        /LIVE2D_AUDIT_AGENT_RUN_SCOPE_MISMATCH/
      )
      const projectRun = insertScopedRun(ctx, {
        scopeKind: 'artProject',
        scopeId: seed.documentIds.preparation
      })
      expect(() => insertAudit(ctx, seed, { id: 'l2da_project', runId: projectRun })).toThrow(
        /LIVE2D_AUDIT_AGENT_RUN_SCOPE_MISMATCH/
      )
    })
  })

  it('prevents duplicate decisions for one check while allowing distinct decision kinds', async () => {
    await withSeed((ctx, seed) => {
      const runId = insertScopedRun(ctx, { scopeId: seed.documentIds.preparation })
      insertAudit(ctx, seed, { id: 'l2da_dup', runId })
      insertDecision(ctx, 'l2da_dup', 'accept_risk', 'props.risk')
      expect(() => insertDecision(ctx, 'l2da_dup', 'accept_risk', 'props.risk')).toThrow(/UNIQUE/i)
      insertDecision(ctx, 'l2da_dup', 'acknowledge_warnings', 'props.risk')
      expect(
        ctx.db
          .prepare('select count(*) as total from live2d_audit_decisions where audit_id = ?')
          .get('l2da_dup')
      ).toEqual({ total: 2 })
    })
  })

  it('keeps audit decisions immutable', async () => {
    await withSeed((ctx, seed) => {
      const runId = insertScopedRun(ctx, { scopeId: seed.documentIds.preparation })
      insertAudit(ctx, seed, { id: 'l2da_immutable', runId })
      insertDecision(ctx, 'l2da_immutable', 'accept_risk', 'background.separability')
      expect(() =>
        ctx.db
          .prepare('update live2d_audit_decisions set reason = ? where audit_id = ?')
          .run('改口', 'l2da_immutable')
      ).toThrow(/LIVE2D_AUDIT_DECISION_IMMUTABLE/)
      expect(() =>
        ctx.db.prepare('delete from live2d_audit_decisions where audit_id = ?').run('l2da_immutable')
      ).toThrow(/LIVE2D_AUDIT_DECISION_IMMUTABLE/)
    })
  })

  it('freezes audit identity columns while allowing status progress', async () => {
    await withSeed((ctx, seed) => {
      const runId = insertScopedRun(ctx, { scopeId: seed.documentIds.preparation })
      insertAudit(ctx, seed, { id: 'l2da_frozen', runId })
      for (const [column, value] of [
        ['input_hash', 'e'.repeat(64)],
        ['subject_asset_id', seed.secondaryArtworkAssetId],
        ['live2d_project_version_id', seed.live2dProjectVersionId],
        ['agent_run_id', runId],
        ['created_at', 1]
      ] as const) {
        expect(() =>
          ctx.db
            .prepare(`update live2d_suitability_audits set ${column} = ? where id = ?`)
            .run(value, 'l2da_frozen')
        ).toThrow(/LIVE2D_AUDIT_IMMUTABLE/)
      }
      ctx.db
        .prepare('update live2d_suitability_audits set status = ? where id = ?')
        .run('running', 'l2da_frozen')
      expect(
        ctx.db.prepare('select status from live2d_suitability_audits where id = ?').get('l2da_frozen')
      ).toEqual({ status: 'running' })
    })
  })

  it('ties report and finish time to the audit lifecycle', async () => {
    await withSeed((ctx, seed) => {
      const previewRun = insertScopedRun(ctx, { scopeId: seed.documentIds.preparation })
      expect(() =>
        insertAudit(ctx, seed, {
          id: 'l2da_no_report',
          runId: previewRun,
          status: 'preview_ready',
          overall: 'pass',
          reportJson: null,
          finishedAt: ctx.clock.now()
        })
      ).toThrow(/CHECK/i)

      const queuedRun = insertScopedRun(ctx, { scopeId: seed.documentIds.preparation })
      expect(() =>
        insertAudit(ctx, seed, {
          id: 'l2da_queued_finished',
          runId: queuedRun,
          status: 'queued',
          finishedAt: ctx.clock.now()
        })
      ).toThrow(/CHECK/i)

      const readyRun = insertScopedRun(ctx, { scopeId: seed.documentIds.preparation })
      insertAudit(ctx, seed, {
        id: 'l2da_ready',
        runId: readyRun,
        status: 'preview_ready',
        overall: 'pass',
        reportJson: JSON.stringify({ schemaVersion: 'live2d-suitability-report/1' }),
        finishedAt: ctx.clock.now()
      })
      expect(
        ctx.db
          .prepare('select status, overall, finished_at from live2d_suitability_audits where id = ?')
          .get('l2da_ready')
      ).toEqual({ status: 'preview_ready', overall: 'pass', finished_at: ctx.clock.now() })
    })
  })
})

describe('Live2D schema guards', () => {
  async function withSeed(run: (ctx: TestApp, seed: Live2DM0Seed) => void | Promise<void>): Promise<void> {
    const ctx = await createTestApp()
    try {
      const seed = await seedLive2DM0(ctx)
      await run(ctx, seed)
    } finally {
      await ctx.close()
    }
  }

  it('applies the reserved 0009 migration between runtime and sandbox migrations', () => {
    const database = fresh()
    const names = (
      database.prepare('select version from schema_migrations order by version').all() as Array<{
        version: string
      }>
    ).map((row) => row.version)
    expect(names.slice(7, 10)).toEqual([
      '0008_agent_runtime',
      '0009_live2d_documents',
      '0010_agent_sandbox_runs'
    ])
  })

  it('rejects a version whose source ArtVersion belongs to another ArtProject', async () => {
    await withSeed((ctx, seed) => {
      const now = ctx.clock.now()
      expect(() =>
        ctx.db
          .prepare(
            `insert into live2d_project_versions
             (id, live2d_project_id, parent_version_id, source_art_version_id, version_number, stage,
              created_at, updated_at, row_version)
             values (?, ?, null, ?, 2, 'preparation', ?, ?, 1)`
          )
          .run(newId('live2dProjectVersion'), seed.live2dProjectId, seed.secondaryArtVersionId, now, now)
      ).toThrow(/LIVE2D_SOURCE_MISMATCH/)
    })
  })

  it('rejects a second document with the same kind in one version', async () => {
    await withSeed((ctx, seed) => {
      const now = ctx.clock.now()
      expect(() =>
        ctx.db
          .prepare(
            `insert into live2d_documents
             (id, live2d_project_version_id, kind, state_json, content_hash, created_at, updated_at, row_version)
             values (?, ?, 'preparation', '{}', ?, ?, ?, 1)`
          )
          .run(newId('live2dDocument'), seed.live2dProjectVersionId, 'a'.repeat(64), now, now)
      ).toThrow(/UNIQUE/)
    })
  })

  it('freezes ModelBuild inputs while allowing status transitions', async () => {
    await withSeed(async (ctx, seed) => {
      const now = ctx.clock.now()
      const psd = await ctx.services.assets.ingestUpload({
        bytes: await png(320, 480),
        declaredMime: 'image/png',
        originalName: 'binding-ready.png',
        requestId: 'migration-test',
        traceId: 'migration-test'
      })
      const jobId = newId('job')
      ctx.db
        .prepare(
          `insert into jobs (id, type, status, payload_json, payload_hash, created_at, updated_at)
           values (?, 'model.build', 'succeeded', '{}', ?, ?, ?)`
        )
        .run(jobId, 'c'.repeat(64), now, now)
      const buildId = newId('modelBuild')
      ctx.db
        .prepare(
          `insert into model_builds
           (id, live2d_project_version_id, source_kind, binding_ready_psd_asset_id,
            preparation_document_hash, layer_state_json, rig_state_json, canvas_transform_json,
            input_manifest_json, input_hash, binder_version, status, stage_validation_json,
            job_id, created_at)
           values (?, ?, 'binder', ?, ?, '{}', '{}', '{}', '{}', ?, 'binder-1.0.0', 'queued', '{}', ?, ?)`
        )
        .run(buildId, seed.live2dProjectVersionId, psd.asset.id, 'd'.repeat(64), 'a'.repeat(64), jobId, now)
      expect(() =>
        ctx.db.prepare('update model_builds set input_hash = ? where id = ?').run('b'.repeat(64), buildId)
      ).toThrow(/MODEL_BUILD_IMMUTABLE/)
      ctx.db
        .prepare(
          `update model_builds
           set status = 'validation_pending', stage_validation_json = '{"passed":true}',
               row_version = row_version + 1, finished_at = ?
           where id = ?`
        )
        .run(now + 1, buildId)
      expect(
        ctx.db.prepare('select status, row_version, finished_at from model_builds where id = ?').get(buildId)
      ).toEqual({ status: 'validation_pending', row_version: 2, finished_at: now + 1 })
    })
  })
})

describe('Live2D PSD asset migration', () => {
  const HASH = 'a'.repeat(64)

  function insertPsd(
    database: Database.Database,
    row: {
      id: string
      sha256: string
      storageKey: string
      width?: number
      height?: number
      layerCount?: number
      byteSize?: number
    }
  ): void {
    database
      .prepare(
        `insert into live2d_psd_assets
         (id, sha256, byte_size, storage_key, width, height, layer_count, metadata_json, created_at)
         values (?, ?, ?, ?, ?, ?, ?, '{}', 1)`
      )
      .run(
        row.id,
        row.sha256,
        row.byteSize ?? 16,
        row.storageKey,
        row.width ?? 1024,
        row.height ?? 1024,
        row.layerCount ?? 5
      )
  }

  it('guards content identity and parse limits of imported PSD assets', () => {
    const database = fresh()
    insertPsd(database, { id: 'psd_a', sha256: HASH, storageKey: 'sha256/aa/a' })
    expect(() => insertPsd(database, { id: 'psd_b', sha256: HASH, storageKey: 'sha256/bb/b' })).toThrow(
      /UNIQUE/i
    )
    expect(() =>
      insertPsd(database, { id: 'psd_c', sha256: 'b'.repeat(64), storageKey: 'sha256/aa/a' })
    ).toThrow(/UNIQUE/i)
    expect(() =>
      insertPsd(database, { id: 'psd_d', sha256: 'c'.repeat(64), storageKey: 'x', layerCount: 0 })
    ).toThrow(/CHECK/i)
    expect(() =>
      insertPsd(database, { id: 'psd_e', sha256: 'd'.repeat(64), storageKey: 'y', layerCount: 257 })
    ).toThrow(/CHECK/i)
    expect(() =>
      insertPsd(database, { id: 'psd_f', sha256: 'e'.repeat(64), storageKey: 'z', width: 0 })
    ).toThrow(/CHECK/i)
    expect(() => insertPsd(database, { id: 'psd_g', sha256: HASH.slice(1), storageKey: 'w' })).toThrow(
      /CHECK/i
    )
    expect(database.prepare('select count(*) as total from live2d_psd_assets').get()).toEqual({ total: 1 })
  })
})

function legacyMigrationsDir(): { dir: string; oldMigrations: string } {
  const dir = mkdtempSync(join(tmpdir(), 'agent2live-migration-0037-'))
  const oldMigrations = join(dir, 'migrations')
  mkdirSync(oldMigrations)
  for (const name of readdirSync(migrations).filter(
    (entry) => /^\d{4}_.+\.sql$/.test(entry) && entry <= '0036_provider_invocation_cache.sql'
  )) {
    copyFileSync(join(migrations, name), join(oldMigrations, name))
  }
  return { dir, oldMigrations }
}

function hex64(char: string): string {
  return char.repeat(64)
}

function seedLegacyModelRows(database: Database.Database): void {
  database.exec(`
    insert into characters (id, title, summary, active_brief_version_id, created_at, updated_at, row_version)
      values ('chr_old', '紫苑', null, null, 1, 1, 1);
    insert into character_brief_versions
      (id, character_id, schema_version, content_json, content_hash, source_kind, created_at)
      values ('cbv_old', 'chr_old', 'character-brief/1', '{}', '${hex64('1')}', 'user', 1);
    insert into model_bundles (id, sha256, byte_size, storage_key, entry, created_at)
      values ('bnd_old', '${hex64('2')}', 1, 'sha256/old', 'model.json', 1),
             ('bnd_imp_old', '${hex64('3')}', 1, 'sha256/imp', 'model.json', 1);
    insert into assets (id, sha256, media_type, byte_size, storage_key, metadata_json, created_at)
      values ('ast_old', '${hex64('a')}', 'image/png', 0, 'sha256/ast_old', '{}', 1);
    insert into art_projects (id, character_id, title, stage, created_at, updated_at, row_version)
      values ('artp_old', 'chr_old', '主立绘', 'art_version_active', 1, 1, 1);
    insert into prompt_drafts
      (id, art_project_id, revision, status, state_json, content_hash, created_at, updated_at, row_version)
      values ('pd_old', 'artp_old', 1, 'committed', '{}', '${hex64('b')}', 1, 1, 1);
    insert into prompt_input_submissions
      (id, art_project_id, draft_id, revision, requirements_json, created_at, row_version)
      values ('pin_old', 'artp_old', 'pd_old', 1, '{}', 1, 1);
    insert into prompt_versions
      (id, art_project_id, input_submission_id, content_json, content_hash, version_number, created_at)
      values ('pv_old', 'artp_old', 'pin_old', '{}', '${hex64('c')}', 1, 1);
    insert into art_versions
      (id, art_project_id, prompt_version_id, artwork_asset_id, source_kind,
       source_json, validation_json, canvas_transform_json, content_hash, version_number, created_at)
      values ('av_old', 'artp_old', 'pv_old', 'ast_old', 'manual_upload', '{}', '{}', '{}',
              '${hex64('d')}', 1, 1);
    insert into live2d_projects
      (id, art_project_id, title, active_version_id, created_at, updated_at, row_version)
      values ('l2d_old', 'artp_old', 'Live2D 制作', null, 1, 1, 1);
    insert into live2d_project_versions
      (id, live2d_project_id, parent_version_id, source_art_version_id, version_number,
       stage, created_at, updated_at, row_version)
      values ('l2dpv_old', 'l2d_old', null, 'av_old', 1, 'rig', 1, 1, 1);
    insert into jobs (id, type, status, payload_json, payload_hash, created_at, updated_at)
      values ('job_old', 'live2d.model_build', 'succeeded', '{}', '${hex64('e')}', 1, 1);
    insert into model_builds
      (id, live2d_project_version_id, source_kind, binding_ready_psd_asset_id,
       preparation_document_hash, layer_state_json, rig_state_json, canvas_transform_json,
       input_manifest_json, input_hash, model_manifest_hash, binder_version, status,
       stage_validation_json, job_id, row_version, created_at, finished_at)
      values ('bld_old', 'l2dpv_old', 'external_import', null, '${hex64('4')}', '{}', '{}', '{}',
              '{}', '${hex64('5')}', '${hex64('6')}', 'test', 'handoff_ready', '{}', 'job_old', 1, 50, 111);
    insert into model_artifacts
      (id, source_kind, source_id, model_build_id, bundle_id, entry, content_digest,
       moc_version, cubism_core_version, runtime_version, capabilities_json, handed_off_at, handoff_target)
      values ('mdl_old', 'model_build', 'bld_old', 'bld_old', 'bnd_old', 'model.json',
              '${hex64('7')}', 4, '4.2', '1.0', '{}', null, null),
             ('mdl_imp_old', 'pet_model_import', 'pmi_old', null, 'bnd_imp_old', 'model.json',
              '${hex64('8')}', 4, '4.2', '1.0', '{}', null, null);
    insert into pet_model_imports (id, artifact_id, status, created_at)
      values ('pmi_old', 'mdl_imp_old', 'validated', 1);
  `)
}

function seedLegacyPetRows(database: Database.Database): void {
  database.exec(`
    insert into pets
      (id, name, character_id, active_model_id, avatar_asset_id, window_config_json,
       enabled, last_started_at, deleted_at, created_at, updated_at, row_version)
      values ('pet_l2d', '紫苑', 'chr_old', null, null,
              '{"x":0,"y":0,"displayId":-1,"scale":1,"clickThrough":false}', 0, null, null, 1, 1, 1),
             ('pet_imp', '白芷', 'chr_old', null, null,
              '{"x":0,"y":0,"displayId":-1,"scale":1,"clickThrough":false}', 0, null, null, 1, 1, 1);
    insert into persona_versions
      (id, pet_id, model_artifact_id, character_brief_version_id, overrides_json, persona_json, prompt_hash, created_at)
      values ('per_l2d', 'pet_l2d', 'mdl_old', 'cbv_old', '{}', '{}', '${hex64('1')}', 1),
             ('per_imp', 'pet_imp', 'mdl_imp_old', 'cbv_old', '{}', '{}', '${hex64('1')}', 1);
    insert into memory_spaces (id, pet_id, model_artifact_id, namespace, created_at, row_version)
      values ('msp_l2d', 'pet_l2d', 'mdl_old', 'character', 1, 1),
             ('msp_imp', 'pet_imp', 'mdl_imp_old', 'character', 1, 1);
    insert into runtime_bindings
      (id, pet_id, model_artifact_id, persona_version_id, motion_map_json,
       provider_connection_id, memory_space_id, chat_mode, updated_at, row_version)
      values ('rtb_l2d', 'pet_l2d', 'mdl_old', 'per_l2d', '{}', null, 'msp_l2d', 'direct', 1, 1),
             ('rtb_imp', 'pet_imp', 'mdl_imp_old', 'per_imp', '{}', null, 'msp_imp', 'direct', 1, 1);
    update pets set active_model_id = 'mdl_old' where id = 'pet_l2d';
    update pets set active_model_id = 'mdl_imp_old' where id = 'pet_imp';
    insert into pet_launches
      (id, pet_id, binding_id, artifact_hash, status, expires_at, error_code,
       created_at, committed_at, updated_at, row_version)
      values ('plt_old', 'pet_l2d', 'rtb_l2d', '${hex64('9')}', 'committed', 10, null, 1, 1, 1, 1);
  `)
}

function assertMigratedPetModels(database: Database.Database): void {
  expect(database.prepare('select id, model_type, model_id from pets order by id').all()).toEqual([
    { id: 'pet_imp', model_type: 'import', model_id: 'pmi_old' },
    { id: 'pet_l2d', model_type: 'live2d', model_id: 'l2dpv_old' }
  ])
  for (const table of ['persona_versions', 'memory_spaces', 'runtime_bindings']) {
    const rows = database.prepare(`select model_type, model_id from ${table} order by id`).all()
    expect(rows).toEqual([
      { model_type: 'import', model_id: 'pmi_old' },
      { model_type: 'live2d', model_id: 'l2dpv_old' }
    ])
  }
  expect(
    database.prepare('select id, kind, from_artifact_id, to_artifact_id from pet_launches').get()
  ).toEqual({ id: 'plt_old', kind: 'activate', from_artifact_id: null, to_artifact_id: 'mdl_old' })
  expect(database.prepare("select completed_at from model_builds where id = 'bld_old'").get()).toEqual({
    completed_at: 111
  })
}

describe('Pet model binding migration', () => {
  it('backfills model identity on pets and bindings from existing artifacts', () => {
    const { dir, oldMigrations } = legacyMigrationsDir()
    const database = openDatabase(join(dir, 'old.sqlite'))
    try {
      migrate(database, oldMigrations)
      database.pragma('foreign_keys = OFF')
      try {
        seedLegacyModelRows(database)
        seedLegacyPetRows(database)
      } finally {
        database.pragma('foreign_keys = ON')
      }
      expect(database.pragma('foreign_key_check')).toEqual([])
      expect(migrate(database, migrations).applied).toEqual([
        '0037_pet_model_update',
        '0038_rename_agent_session_entrypoint',
        '0039_rename_skill_approval_trigger',
        '0040_live2d_edit_run_results',
        '0041_remove_agent_child_results',
        '0042_purge_legacy_agent_events',
        '0043_agent_tool_settings',
        '0044_user_tasks',
        '0045_pet_memory_revisions',
        '0046_web',
        '0047_external_task_hooks',
        '0048_live2d_facial_expressions',
        '0049_provider_connection_preset',
        '0050_generation_request_legacy_hash',
        '0051_agent_approval_review',
        '0052_single_live2d_project'
      ])
      assertMigratedPetModels(database)
    } finally {
      database.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('live2d edit run results migration', () => {
  it('preserves edit runs and operations that reference them while relaxing uniqueness', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent2live-migration-0040-'))
    const oldMigrations = join(dir, 'migrations')
    mkdirSync(oldMigrations)
    for (const name of readdirSync(migrations).filter(
      (entry) => /^\d{4}_.+\.sql$/.test(entry) && entry <= '0039_rename_skill_approval_trigger.sql'
    )) {
      copyFileSync(join(migrations, name), join(oldMigrations, name))
    }
    const database = openDatabase(join(dir, 'old.sqlite'))
    try {
      migrate(database, oldMigrations)
      seedLegacyModelRows(database)
      database.exec(`
        insert into live2d_documents
          (id, live2d_project_version_id, kind, state_json, content_hash, created_at, updated_at, row_version)
          values ('l2ddoc_old', 'l2dpv_old', 'layers', '{}', '${hex64('9')}', 1, 1, 1);
        insert into agent_sessions (id, created_at) values ('ases_old', 1);
        insert into agent_runs
          (id, session_id, parent_run_id, definition_id, definition_version, scope_kind, scope_id,
           status, input_hash, context_json, provider_connection_id, provider_model_id,
           idempotency_key, output_json, error_code, created_at, finished_at)
          values ('arun_old', 'ases_old', null, 'live2d.layers.optimize', '7.0.0',
                  'live2dDocument', 'l2ddoc_old', 'completed', '${hex64('a')}', '{}',
                  null, null, 'legacy-edit-run', null, null, 1, 2);
        insert into live2d_edit_runs
          (id, agent_run_id, document_id, base_row_version, base_content_hash, intent,
           operation_source, proposal_schema, proposal_hash, context_json, candidate_state_json,
           before_asset_ids_json, after_asset_ids_json, evidence_json, status, created_at, finished_at)
          values ('l2drun_old', 'arun_old', 'l2ddoc_old', 1, '${hex64('b')}', '旧候选',
                  'ai', 'live2d-layer-agent-proposal/2', '${hex64('c')}', '{}', '{}',
                  '[]', '[]', '{}', 'preview_ready', 1, 1);
        insert into live2d_edit_operations
          (id, document_id, sequence, before_state_json, after_state_json, before_hash, after_hash,
           source, edit_run_id, status, result_row_version, created_at, undone_at)
          values ('l2dop_old', 'l2ddoc_old', 1, '{}', '{}', '${hex64('d')}', '${hex64('e')}',
                  'ai', 'l2drun_old', 'applied', 2, 1, null);
      `)

      expect(migrate(database, migrations).applied).toEqual(EXPECTED_MIGRATIONS.slice(39))
      expect(database.pragma('foreign_key_check')).toEqual([])
      expect(
        database
          .prepare(
            'select result_id, candidate_operations_json, candidate_state_json from live2d_edit_runs where id = ?'
          )
          .get('l2drun_old')
      ).toEqual({ result_id: 'default', candidate_operations_json: null, candidate_state_json: '{}' })
      expect(
        database
          .prepare('select edit_run_id, document_id from live2d_edit_operations where id = ?')
          .get('l2dop_old')
      ).toEqual({ edit_run_id: 'l2drun_old', document_id: 'l2ddoc_old' })
      expect(
        database
          .prepare(
            `select name from sqlite_master
             where type = 'trigger' and tbl_name in ('live2d_edit_runs', 'live2d_edit_operations')
             order by name`
          )
          .all()
      ).toEqual([
        { name: 'trg_live2d_edit_operations_document_immutable' },
        { name: 'trg_live2d_edit_operations_run_document_insert' },
        { name: 'trg_live2d_edit_operations_run_document_update' },
        { name: 'trg_live2d_edit_operations_sequence_positive' },
        { name: 'trg_live2d_edit_runs_agent_run_insert' },
        { name: 'trg_live2d_edit_runs_identity_immutable' }
      ])
      database
        .prepare(
          `insert into live2d_edit_runs
           (id, agent_run_id, document_id, base_row_version, base_content_hash, intent,
            operation_source, proposal_schema, proposal_hash, context_json, candidate_state_json,
            candidate_operations_json, result_id, before_asset_ids_json, after_asset_ids_json,
            evidence_json, status, created_at, finished_at)
           values ('l2drun_second', 'arun_old', 'l2ddoc_old', 1, '${hex64('b')}', '第二结果',
                   'ai', 'live2d-layer-state/1', '${hex64('f')}', '{}', null, '[]', 'eyes.closed',
                   '[]', '[]', '{}', 'preview_ready', 2, 2)`
        )
        .run()
      expect(
        database
          .prepare('select count(*) as count from live2d_edit_runs where agent_run_id = ?')
          .get('arun_old')
      ).toEqual({ count: 2 })
    } finally {
      database.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
