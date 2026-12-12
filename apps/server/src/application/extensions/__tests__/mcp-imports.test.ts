import { afterEach, describe, expect, it } from 'vitest'
import type { McpServerConfig } from '../../mcp/server-config'
import type { ToolSourceService, ToolSourceSyncResult } from '../../mcp/tool-source'
import { createTestDatabase, type TestDatabase } from '../../../../tests/helpers/app'
import { FakeClock } from '../../../platform/services/clock'
import { createMcpImportService } from '../mcp-imports'

let fixture: TestDatabase | null = null

afterEach(() => {
  fixture?.db.close()
  fixture = null
})

function insertServer(config: McpServerConfig): void {
  const now = 1_700_000_000_000
  fixture!.db
    .prepare(
      `insert into mcp_servers
       (id, name, transport, source, config_json, connection_status, lifecycle,
        row_version, created_at, updated_at)
       values (?, ?, ?, 'custom', ?, 'connected', 'active', 1, ?, ?)`
    )
    .run(config.id, config.id, config.transport, JSON.stringify(config), now, now)
}

describe('MCP import service', () => {
  it('restores existing resources when a later server fails to connect', async () => {
    fixture = createTestDatabase()
    const toolSource = {
      async sync(config: McpServerConfig): Promise<ToolSourceSyncResult> {
        if (config.id === 'broken') {
          return {
            sourceId: config.id,
            status: 'unavailable',
            discovered: 0,
            created: 0,
            changed: 0,
            unchanged: 0,
            disabled: 0,
            rejected: [],
            errorCode: 'MCP_CONNECTION_FAILED'
          }
        }
        insertServer(config)
        return {
          sourceId: config.id,
          status: 'healthy',
          discovered: 1,
          created: 1,
          changed: 0,
          unchanged: 0,
          disabled: 0,
          rejected: []
        }
      },
      listApproved: () => [],
      async listRemoteTools() {
        return []
      }
    } as unknown as ToolSourceService
    const service = createMcpImportService({
      db: fixture.db,
      clock: new FakeClock(1_700_000_000_000),
      toolSource
    })

    await expect(
      service.commit({
        mcpServers: {
          working: {
            command: 'node',
            args: ['server.js'],
            env: { TOKEN: 'secret:sec_working' }
          },
          broken: {
            command: 'node',
            args: ['broken.js'],
            env: { TOKEN: 'secret:sec_broken' }
          }
        }
      })
    ).rejects.toMatchObject({ code: 'MCP_CONNECTION_FAILED' })

    expect(fixture.db.prepare('select count(*) as count from mcp_servers').get()).toEqual({
      count: 0
    })
    expect(fixture.db.prepare('select count(*) as count from pet_extension_settings').get()).toEqual({
      count: 0
    })
  })
})
