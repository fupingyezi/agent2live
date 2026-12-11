import { afterEach, describe, expect, it } from 'vitest'
import { createTestApp, type TestApp } from '../../../tests/helpers/app'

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

function seedMcpServer(target: TestApp, input: {
  id: string
  name: string
  source: 'builtin' | 'custom'
  status?: 'connected' | 'failed'
}) {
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
    method?: 'GET' | 'PATCH'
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
      headers: { ...app.auth, 'if-match': '0' },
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
})
