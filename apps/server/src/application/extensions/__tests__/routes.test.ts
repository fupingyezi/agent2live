import { afterEach, describe, expect, it } from 'vitest'
import { createTestApp, type TestApp } from '../../../../tests/helpers/app'

let app: TestApp | null = null

interface InjectedResponse {
  statusCode: number
  body: string
  json(): any
}

afterEach(async () => {
  await app?.close()
  app = null
})

function seedMcpServer(
  target: TestApp,
  input: {
    id: string
    name: string
    source: 'builtin' | 'custom'
    status?: 'connected' | 'failed'
  }
) {
  const now = target.clock.now()
  target.db
    .prepare(
      `insert into mcp_servers
       (id, name, transport, source, config_json, connection_status, lifecycle, row_version, created_at, updated_at)
       values (?, ?, 'http', ?, ?, ?, 'active', 1, ?, ?)`
    )
    .run(
      input.id,
      input.name,
      input.source,
      JSON.stringify({ url: `https://${input.id}.example/mcp`, headers: {} }),
      input.status ?? 'connected',
      now,
      now
    )
}

async function request(
  path: string,
  init: {
    method?: 'GET' | 'POST' | 'PATCH' | 'DELETE'
    headers?: Record<string, string>
    payload?: string | Record<string, unknown>
  } = {}
): Promise<InjectedResponse> {
  return app!.app.inject({
    method: 'GET',
    url: path,
    headers: app!.auth,
    ...init
  }) as unknown as Promise<InjectedResponse>
}

describe('extension routes', () => {
  it('returns only pet-visible resources grouped by kind and source', async () => {
    app = await createTestApp()
    seedMcpServer(app, { id: 'pet-builtin', name: '桌宠内置服务', source: 'builtin' })
    seedMcpServer(app, { id: 'workbench-hidden', name: '内部服务', source: 'builtin' })
    seedMcpServer(app, { id: 'remote-tools', name: '远程工具', source: 'custom' })

    const response = await request('/api/v1/extensions/pet-resources')

    expect(response.statusCode).toBe(200)
    const body = response.json()
    expect(body.schemaVersion).toBe('extensions/1')
    expect(body.mcpServers.builtin).toHaveLength(0)
    expect(body.mcpServers.custom).toEqual([
      expect.objectContaining({ id: 'remote-tools', enabled: false, readOnly: false })
    ])
    expect(response.body).not.toContain('内部服务')
    expect(response.body).not.toContain('workbench-hidden')
  })

  it('enables a custom MCP server after validating hash and permission policy', async () => {
    app = await createTestApp()
    seedMcpServer(app, { id: 'remote-tools', name: '远程工具', source: 'custom' })
    app.db.prepare("update permission_policies set decision = 'allow' where capability = 'network'").run()
    const before = (await request('/api/v1/extensions/pet-resources')).json()
    const item = before.mcpServers.custom[0]

    const response = await request('/api/v1/extensions/mcp-servers/remote-tools', {
      method: 'PATCH',
      headers: { ...app.auth, 'if-match': String(item.rowVersion) },
      payload: {
        contentHash: item.contentHash,
        enabled: true
      }
    })

    expect(response.statusCode).toBe(200)
    expect(response.json()).toMatchObject({ id: 'remote-tools', enabled: true, rowVersion: 1 })
    expect(
      app.db
        .prepare(
          "select enabled from pet_extension_settings where extension_kind = 'mcp' and extension_id = 'remote-tools'"
        )
        .get()
    ).toEqual({ enabled: 1 })
  })

  it('rejects stale hashes and built-in writes', async () => {
    app = await createTestApp()
    seedMcpServer(app, { id: 'pet-builtin', name: '桌宠内置服务', source: 'builtin' })
    seedMcpServer(app, { id: 'remote-tools', name: '远程工具', source: 'custom' })
    app.db.prepare("update permission_policies set decision = 'allow' where capability = 'network'").run()

    const stale = await request('/api/v1/extensions/mcp-servers/remote-tools', {
      method: 'PATCH',
      headers: { ...app.auth, 'if-match': '0' },
      payload: { contentHash: 'f'.repeat(64), enabled: true }
    })
    expect(stale.statusCode).toBe(409)
    expect(stale.json().error.code).toBe('PET_RESOURCE_HASH_CHANGED')

    const builtin = await request('/api/v1/extensions/mcp-servers/pet-builtin', {
      method: 'PATCH',
      headers: { ...app.auth, 'if-match': '0' },
      payload: { contentHash: 'f'.repeat(64), enabled: true }
    })
    expect(builtin.statusCode).toBe(403)
    expect(builtin.json().error.code).toBe('PET_RESOURCE_SCOPE_DENIED')
  })

  it('rejects network resources when the network policy is deny', async () => {
    app = await createTestApp()
    seedMcpServer(app, { id: 'remote-tools', name: '远程工具', source: 'custom' })
    const item = (await request('/api/v1/extensions/pet-resources')).json().mcpServers.custom[0]

    const response = await request('/api/v1/extensions/mcp-servers/remote-tools', {
      method: 'PATCH',
      headers: { ...app.auth, 'if-match': '0' },
      payload: { contentHash: item.contentHash, enabled: true }
    })

    expect(response.statusCode).toBe(409)
    expect(response.json().error.code).toBe('PET_RESOURCE_DISABLED')
  })

  it('previews, commits, lists, and deletes a custom HTTP tool', async () => {
    app = await createTestApp()
    const manifest = {
      schemaVersion: 'custom-tool/1',
      id: 'project-summary',
      version: '1.0.0',
      name: '项目摘要',
      description: '读取项目摘要',
      inputSchema: {
        type: 'object',
        properties: { projectId: { type: 'string' } },
        required: ['projectId'],
        additionalProperties: false
      },
      execution: {
        kind: 'http',
        method: 'POST',
        url: 'https://example.com/tools/project-summary',
        headers: { Authorization: 'secret:sec_tool' },
        timeoutMs: 30_000
      },
      sideEffect: 'read',
      approval: 'policy'
    }

    const preview = await request('/api/v1/extensions/tool-imports/preview', {
      method: 'POST',
      payload: manifest
    })
    expect(preview.statusCode).toBe(200)
    expect(preview.json().manifest.execution.headers.Authorization).toBe('[secret]')

    const commit = await request('/api/v1/extensions/tool-imports/commit', {
      method: 'POST',
      payload: manifest
    })
    expect(commit.statusCode).toBe(200)
    expect(commit.json().items[0]).toMatchObject({ id: 'project-summary', enabled: false })

    const list = await request('/api/v1/extensions/tools')
    expect(list.json().items).toHaveLength(1)

    const deleted = await request('/api/v1/extensions/tools/project-summary', {
      method: 'DELETE'
    })
    expect(deleted.statusCode).toBe(204)
  })

  it('previews MCP JSON without persisting or exposing secret values', async () => {
    app = await createTestApp()
    const response = await request('/api/v1/extensions/mcp-server-imports/preview', {
      method: 'POST',
      payload: {
        mcpServers: {
          filesystem: {
            command: 'node',
            args: ['server.js'],
            env: { TOKEN: 'raw-secret' }
          }
        }
      }
    })
    expect(response.statusCode).toBe(200)
    expect(response.json().candidates[0]).toMatchObject({
      suggestedId: 'filesystem',
      transport: 'stdio'
    })
    expect(response.json().candidates[0].config.env.TOKEN).toBe('[secret]')
    expect(app.db.prepare('select count(*) as count from mcp_servers').get()).toEqual({ count: 0 })
  })
})

it('exposes ready local tools and rejects writes to their settings', async () => {
  app = await createTestApp()
  const body = (await request('/api/v1/extensions/pet-resources')).json()
  expect(body.tools.builtin.map((item: { id: string }) => item.id).sort()).toEqual([
    'calc.eval',
    'clock.now',
    'system.get_context'
  ])
  for (const item of body.tools.builtin) {
    expect(item).toMatchObject({ readOnly: true, enabled: true, approval: 'never', status: 'ready' })
  }
  const denied = await request('/api/v1/extensions/tools/calc.eval', {
    method: 'PATCH',
    payload: {
      enabled: false,
      contentHash: body.tools.builtin.find((item: { id: string }) => item.id === 'calc.eval').contentHash
    }
  })
  expect(denied.json().error.code).toBe('PET_RESOURCE_SCOPE_DENIED')
})
