import type Database from 'better-sqlite3'
import { hashCanonical } from '@agent2live/contracts'
import { AppError } from '../../platform/errors'
import type { Clock } from '../../platform/services/clock'
import { normalizeMcpImport } from '../mcp/config-import'
import type { ToolSourceService } from '../mcp/tool-server'

export interface McpImportService {
  preview(input: unknown): ReturnType<typeof normalizeMcpImport>
  commit(input: unknown): Promise<unknown[]>
}

interface McpServerRow {
  id: string
  name: string
  transport: string
  source: string
  config_json: string
  connection_status: string
  lifecycle: string
  row_version: number
  created_at: number
  updated_at: number
}

interface McpToolRow {
  id: string
  server_id: string
  name: string
  schema_hash: string
  approved_schema_hash: string | null
  risk: string
  status: string
  created_at: number
  updated_at: number
}

interface ExtensionSettingRow {
  extension_kind: string
  extension_id: string
  version: string
  content_hash: string
  enabled: number
  row_version: number
  updated_at: number
}

function redactConfig(value: ReturnType<typeof normalizeMcpImport>['candidates'][number]['config']) {
  if (value.transport === 'stdio') {
    return {
      ...value,
      env: Object.fromEntries(Object.keys(value.env).map((key) => [key, '[secret]'])),
      args: [...value.args]
    }
  }
  return {
    ...value,
    headers: Object.fromEntries(Object.keys(value.headers).map((key) => [key, '[secret]']))
  }
}

function restoreSnapshot(
  db: Database.Database,
  ids: readonly string[],
  snapshot: {
    servers: McpServerRow[]
    tools: McpToolRow[]
    settings: ExtensionSettingRow[]
  }
): void {
  if (ids.length === 0) return
  const placeholders = ids.map(() => '?').join(', ')
  db.transaction(() => {
    db.prepare(
      `delete from pet_extension_settings where extension_kind = 'mcp' and extension_id in (${placeholders})`
    ).run(...ids)
    db.prepare(`delete from mcp_tools where server_id in (${placeholders})`).run(...ids)
    db.prepare(`delete from mcp_servers where id in (${placeholders})`).run(...ids)
    const insertServer = db.prepare(
      `insert into mcp_servers
       (id, name, transport, source, config_json, connection_status, lifecycle,
        row_version, created_at, updated_at)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    for (const row of snapshot.servers) {
      insertServer.run(
        row.id,
        row.name,
        row.transport,
        row.source,
        row.config_json,
        row.connection_status,
        row.lifecycle,
        row.row_version,
        row.created_at,
        row.updated_at
      )
    }
    const insertTool = db.prepare(
      `insert into mcp_tools
       (id, server_id, name, schema_hash, approved_schema_hash, risk, status, created_at, updated_at)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    for (const row of snapshot.tools) {
      insertTool.run(
        row.id,
        row.server_id,
        row.name,
        row.schema_hash,
        row.approved_schema_hash,
        row.risk,
        row.status,
        row.created_at,
        row.updated_at
      )
    }
    const insertSetting = db.prepare(
      `insert into pet_extension_settings
       (extension_kind, extension_id, version, content_hash, enabled, row_version, updated_at)
       values (?, ?, ?, ?, ?, ?, ?)`
    )
    for (const row of snapshot.settings) {
      insertSetting.run(
        row.extension_kind,
        row.extension_id,
        row.version,
        row.content_hash,
        row.enabled,
        row.row_version,
        row.updated_at
      )
    }
  })()
}

function validateImportSources(
  normalized: ReturnType<typeof normalizeMcpImport>,
  toolSource: ToolSourceService
) {
  for (const candidate of normalized.candidates) {
    const config = candidate.config
    if (toolSource.isBuiltin?.(config.id))
      throw new AppError('MCP_IMPORT_INVALID', { reason: 'reserved_builtin_source' })
    const secretValues =
      config.transport === 'stdio' ? Object.values(config.env) : Object.values(config.headers)
    if (secretValues.some((value) => !value.startsWith('secret:'))) {
      throw new AppError('MCP_IMPORT_INVALID', { reason: 'secret_broker_required' })
    }
  }
}

export function createMcpImportService(input: {
  db: Database.Database
  clock: Clock
  toolSource: ToolSourceService
}): McpImportService {
  const preview = (value: unknown) => {
    const result = normalizeMcpImport(value)
    return {
      issues: result.issues,
      candidates: result.candidates.map((candidate) => ({
        ...candidate,
        config: redactConfig(candidate.config)
      }))
    }
  }

  return {
    preview,
    async commit(raw) {
      const normalized = normalizeMcpImport(raw)
      if (normalized.issues.length > 0) {
        throw new AppError('MCP_IMPORT_INVALID', {
          reason: normalized.issues[0]?.code ?? 'invalid_import'
        })
      }
      validateImportSources(normalized, input.toolSource)
      const ids = [...new Set(normalized.candidates.map((candidate) => candidate.config.id))]
      const placeholders = ids.map(() => '?').join(', ')
      const snapshot =
        ids.length === 0
          ? { servers: [], tools: [], settings: [] }
          : {
              servers: input.db
                .prepare(`select * from mcp_servers where id in (${placeholders}) order by id`)
                .all(...ids) as McpServerRow[],
              tools: input.db
                .prepare(`select * from mcp_tools where server_id in (${placeholders}) order by id`)
                .all(...ids) as McpToolRow[],
              settings: input.db
                .prepare(
                  `select * from pet_extension_settings
                   where extension_kind = 'mcp' and extension_id in (${placeholders})
                   order by extension_id, version`
                )
                .all(...ids) as ExtensionSettingRow[]
            }
      const committed: unknown[] = []
      try {
        for (const candidate of normalized.candidates) {
          const config = candidate.config
          const result = await input.toolSource.sync(config)
          if (result.status !== 'healthy') throw new AppError('MCP_CONNECTION_FAILED')
          const stored = input.db
            .prepare('select config_json from mcp_servers where id = ?')
            .get(config.id) as { config_json: string } | undefined
          if (!stored) throw new AppError('MCP_CONNECTION_FAILED')
          input.db
            .prepare('update mcp_servers set name = ?, updated_at = ? where id = ?')
            .run(candidate.name, input.clock.now(), config.id)
          const contentHash = hashCanonical({
            transport: config.transport,
            config: JSON.parse(stored.config_json) as unknown
          })
          input.db
            .prepare(
              `insert into pet_extension_settings
           (extension_kind, extension_id, version, content_hash, enabled, row_version, updated_at)
           values ('mcp', ?, '', ?, 0, 1, ?)
           on conflict(extension_kind, extension_id, version) do nothing`
            )
            .run(config.id, contentHash, input.clock.now())
          committed.push({ id: config.id, name: candidate.name, toolCount: result.discovered })
        }
      } catch (error) {
        restoreSnapshot(input.db, ids, snapshot)
        throw error
      }
      return committed
    }
  }
}
