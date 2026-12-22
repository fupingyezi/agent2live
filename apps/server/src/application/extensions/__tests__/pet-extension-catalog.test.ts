import { afterEach, describe, expect, it } from 'vitest'
import { createTestDatabase, type TestDatabase } from '../../../../tests/helpers/app'
import { createPetExtensionCatalog } from '../pet-extension-catalog'

let fixture: TestDatabase | null = null

afterEach(() => {
  fixture?.db.close()
  fixture = null
})

function setup() {
  fixture = createTestDatabase()
  return fixture
}

const BUILTIN_TOOL_KEYS = ['tool:clock.now', 'tool:calc.eval', 'tool:system.get_context']

describe('pet extension catalog', () => {
  it('projects only explicit pet built-ins and custom resources', async () => {
    const { db } = setup()
    const now = 1_700_000_000_000
    db.prepare(
      `insert into mcp_servers
       (id, name, transport, source, config_json, connection_status, lifecycle, row_version, created_at, updated_at)
       values (?, ?, ?, ?, ?, ?, 'active', 1, ?, ?)`
    ).run(
      'pet-builtin',
      '桌宠文件工具',
      'stdio',
      'builtin',
      JSON.stringify({ command: 'builtin', args: [], env: {} }),
      'connected',
      now,
      now
    )
    db.prepare(
      `insert into mcp_servers
       (id, name, transport, source, config_json, connection_status, lifecycle, row_version, created_at, updated_at)
       values (?, ?, ?, ?, ?, ?, 'active', 1, ?, ?)`
    ).run(
      'workbench-secret',
      '内部调试工具',
      'stdio',
      'builtin',
      JSON.stringify({ command: 'secret', args: [], env: {} }),
      'connected',
      now,
      now
    )
    db.prepare(
      `insert into mcp_servers
       (id, name, transport, source, config_json, connection_status, lifecycle, row_version, created_at, updated_at)
       values (?, ?, ?, 'custom', ?, 'connected', 'active', 1, ?, ?)`
    ).run(
      'remote-tools',
      '远程工具',
      'http',
      JSON.stringify({ url: 'https://example.com/mcp', headers: {} }),
      now,
      now
    )
    db.prepare(
      `insert into custom_tools (id, current_version_id, status, row_version, created_at, updated_at)
       values ('project-summary', 'ctv_1', 'ready', 1, ?, ?)`
    ).run(now, now)
    db.prepare(
      `insert into custom_tool_versions
       (id, tool_id, version, name, description, manifest_json, input_schema_json, content_hash,
        side_effect, approval, created_at)
       values ('ctv_1', 'project-summary', '1.0.0', '项目摘要', '读取项目摘要', '{}', '{}', ?,
               'read', 'policy', ?)`
    ).run('a'.repeat(64), now)

    const manifest = {
      schemaVersion: 'skill-manifest/1',
      id: 'pet-skill',
      version: '1.0.0',
      title: '桌宠技能',
      description: '桌宠专用技能',
      instructions: 'instructions.md',
      references: [],
      resources: [],
      allowedTools: ['custom.project-summary'],
      limits: { maxReferenceBytes: 1024, maxTotalBytes: 2048 }
    }
    db.prepare(
      `insert into agent_skills
       (id, version, hash, manifest_json, status, created_at, source, included_in_pet,
        model_invocable, user_invocable)
       values (?, '1.0.0', ?, ?, 'active', ?, 'custom', 1, 1, 1)`
    ).run('pet-skill', 'b'.repeat(64), JSON.stringify(manifest), now)

    const catalog = createPetExtensionCatalog({
      db,
      builtinMcpServerIds: ['pet-builtin'],
      builtinSkillIds: []
    })
    const items = await catalog.list()
    expect(items.map((item) => `${item.extensionKind}:${item.id}`)).toEqual([
      ...BUILTIN_TOOL_KEYS,
      'tool:project-summary',
      'mcp:pet-builtin',
      'mcp:remote-tools',
      'skill:pet-skill'
    ])
    expect(items.find((item) => item.id === 'pet-builtin')).toMatchObject({
      source: 'builtin',
      readOnly: true,
      enabled: true
    })
    expect(items.find((item) => item.id === 'remote-tools')).toMatchObject({
      source: 'custom',
      readOnly: false,
      enabled: false,
      rowVersion: 0
    })
    expect(items.find((item) => item.id === 'project-summary')).toMatchObject({
      source: 'custom',
      readOnly: false,
      enabled: false,
      rowVersion: 0
    })
    expect(JSON.stringify(items)).not.toContain('内部调试工具')
    expect(JSON.stringify(items)).not.toContain('workbench-secret')
  })

  it('marks a custom resource as needing reauthorization when its setting hash is stale', async () => {
    const { db } = setup()
    const now = 1_700_000_000_000
    db.prepare(
      `insert into mcp_servers
       (id, name, transport, source, config_json, connection_status, lifecycle, row_version, created_at, updated_at)
       values ('remote-tools', '远程工具', 'http', 'custom', ?, 'connected', 'active', 1, ?, ?)`
    ).run(JSON.stringify({ url: 'https://example.com/mcp', headers: {} }), now, now)
    db.prepare(
      `insert into pet_extension_settings
       (extension_kind, extension_id, version, content_hash, enabled, row_version, updated_at)
       values ('mcp', 'remote-tools', '', ?, 1, 2, ?)`
    ).run('f'.repeat(64), now)

    const catalog = createPetExtensionCatalog({
      db,
      builtinMcpServerIds: [],
      builtinSkillIds: []
    })
    expect(await catalog.find('mcp', 'remote-tools')).toMatchObject({
      id: 'remote-tools',
      status: 'reauthorization_required',
      enabled: false
    })
  })
})
