import type Database from 'better-sqlite3'
import { hashCanonical } from '@agent2live/contracts'
import { AppError } from '../../platform/errors'
import type { Clock } from '../../platform/services/clock'
import { normalizeMcpImport } from '../mcp/config-import'
import type { ToolSourceService } from '../mcp/tool-source'

export interface McpImportService {
  preview(input: unknown): ReturnType<typeof normalizeMcpImport>
  commit(input: unknown): Promise<unknown[]>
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
      const committed: unknown[] = []
      for (const candidate of normalized.candidates) {
        const config = candidate.config
        const secretValues =
          config.transport === 'stdio' ? Object.values(config.env) : Object.values(config.headers)
        if (secretValues.some((value) => !value.startsWith('secret:'))) {
          throw new AppError('MCP_IMPORT_INVALID', { reason: 'secret_broker_required' })
        }
        const result = await input.toolSource.sync(config)
        if (result.status !== 'healthy') throw new AppError('MCP_CONNECTION_FAILED')
        const stored = input.db.prepare('select config_json from mcp_servers where id = ?').get(config.id) as
          | { config_json: string }
          | undefined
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
      return committed
    }
  }
}
