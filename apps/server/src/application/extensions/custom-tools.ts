import type Database from 'better-sqlite3'
import { z } from 'zod'
import {
  customToolManifestSchema,
  hashCanonical,
  type CustomToolDto,
  type CustomToolManifest
} from '@agent2live/contracts'
import { defineTool, type ToolHandle } from '@agent2live/agent-runtime'
import { AppError } from '../../platform/errors'
import type { Clock } from '../../platform/services/clock'
import type { SecretResolver } from '../../platform/services/secret-resolver'
import { convertMcpInputSchema } from '../mcp/json-schema'
import { createSafeMcpFetch, type McpFetch } from '../mcp/safe-fetch'

interface CustomToolRow {
  id: string
  version: string
  name: string
  description: string
  manifest_json: string
  input_schema_json: string
  content_hash: string
  side_effect: 'read' | 'proposal' | 'workspace-write' | 'external'
  approval: 'never' | 'policy' | 'always'
  status: 'ready' | 'invalid' | 'deleted'
  row_version: number
  created_at: number
  updated_at: number
}

interface VersionRow {
  id: string
  version: string
  content_hash: string
  manifest_json: string
}

export interface CustomToolPreview {
  id: string
  version: string
  name: string
  description: string
  contentHash: string
  manifest: {
    [key: string]: unknown
    execution: {
      [key: string]: unknown
      headers: Record<string, string>
    }
  }
}

export interface CustomToolService {
  preview(input: unknown): CustomToolPreview
  commit(input: unknown | readonly unknown[]): Promise<CustomToolDto[]>
  list(): CustomToolDto[]
  delete(id: string): Promise<void>
  currentHandles(): readonly ToolHandle[]
}

export interface CustomToolServiceOptions {
  db: Database.Database
  clock: Clock
  ids: { next(kind: 'customToolVersion'): string }
  secrets: SecretResolver
  fetch?: McpFetch
}

const MAX_OUTPUT_BYTES = 32_768

function manifestOrThrow(input: unknown): CustomToolManifest {
  const parsed = customToolManifestSchema.safeParse(input)
  if (!parsed.success) {
    throw new AppError('REQUEST_INVALID', {
      reason: parsed.error.issues[0]?.message ?? 'custom_tool_manifest_invalid'
    })
  }
  return parsed.data
}

function contentHashOf(manifest: CustomToolManifest): string {
  return hashCanonical(manifest)
}

function rowToDto(row: CustomToolRow): CustomToolDto {
  return {
    id: row.id,
    source: 'custom',
    name: row.name,
    description: row.description,
    version: row.version,
    contentHash: row.content_hash,
    status: row.status,
    enabled: false,
    readOnly: false,
    approval: row.approval,
    rowVersion: row.row_version,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  }
}

export function createCustomToolService(options: CustomToolServiceOptions): CustomToolService {
  const { db, clock, ids, secrets } = options
  const fetchImpl = options.fetch ?? createSafeMcpFetch()

  const currentRows = (): CustomToolRow[] =>
    db
      .prepare(
        `select t.id, v.version, v.name, v.description, v.manifest_json, v.input_schema_json,
                v.content_hash, v.side_effect, v.approval, t.status, t.row_version,
                t.created_at, t.updated_at
         from custom_tools t
         join custom_tool_versions v on v.id = t.current_version_id
         where t.status <> 'deleted'
         order by t.id asc`
      )
      .all() as CustomToolRow[]

  function dtoFor(id: string): CustomToolDto | null {
    const row = currentRows().find((entry) => entry.id === id)
    if (!row) return null
    const settings = db
      .prepare(
        `select enabled, row_version from pet_extension_settings
         where extension_kind = 'tool' and extension_id = ? and version = ? and content_hash = ?`
      )
      .get(id, row.version, row.content_hash) as
      | { enabled: number; row_version: number }
      | undefined
    return {
      ...rowToDto(row),
      enabled: settings?.enabled === 1,
      rowVersion: settings?.row_version ?? row.row_version
    }
  }

  function preview(input: unknown): CustomToolPreview {
    const manifest = manifestOrThrow(input)
    return {
      id: manifest.id,
      version: manifest.version,
      name: manifest.name,
      description: manifest.description,
      contentHash: contentHashOf(manifest),
      manifest: {
        ...manifest,
        execution: {
          ...manifest.execution,
          headers: Object.fromEntries(
            Object.keys(manifest.execution.headers).map((name) => [name, '[secret]'])
          )
        }
      }
    }
  }

  async function commitOne(input: unknown): Promise<CustomToolDto> {
    const manifest = manifestOrThrow(input)
    const contentHash = contentHashOf(manifest)
    db.transaction(() => {
      const tool = db
        .prepare('select status from custom_tools where id = ?')
        .get(manifest.id) as { status: string } | undefined
      const now = clock.now()
      if (!tool) {
        db.prepare(
          `insert into custom_tools (id, current_version_id, status, row_version, created_at, updated_at)
           values (?, null, 'ready', 1, ?, ?)`
        ).run(manifest.id, now, now)
      } else if (tool.status === 'deleted') {
        throw new AppError('PET_RESOURCE_NOT_FOUND')
      }

      const existing = db
        .prepare(
          `select id, version, content_hash, manifest_json from custom_tool_versions
           where tool_id = ? and version = ?`
        )
        .get(manifest.id, manifest.version) as VersionRow | undefined
      let versionId: string
      if (existing) {
        if (existing.content_hash !== contentHash) {
          throw new AppError('REQUEST_INVALID', { reason: 'custom_tool_version_conflict' })
        }
        versionId = existing.id
      } else {
        versionId = ids.next('customToolVersion')
        db.prepare(
          `insert into custom_tool_versions
           (id, tool_id, version, name, description, manifest_json, input_schema_json,
            content_hash, side_effect, approval, created_at)
           values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          versionId,
          manifest.id,
          manifest.version,
          manifest.name,
          manifest.description,
          JSON.stringify(manifest),
          JSON.stringify(manifest.inputSchema),
          contentHash,
          manifest.sideEffect,
          manifest.approval,
          now
        )
      }
      db.prepare(
        `update custom_tools
         set current_version_id = ?, status = 'ready', row_version = row_version + 1, updated_at = ?
         where id = ?`
      ).run(versionId, now, manifest.id)
      db.prepare(
        `insert into pet_extension_settings
         (extension_kind, extension_id, version, content_hash, enabled, row_version, updated_at)
         values ('tool', ?, ?, ?, 0, 1, ?)
         on conflict(extension_kind, extension_id, version) do nothing`
      ).run(manifest.id, manifest.version, contentHash, now)
    })()
    const dto = dtoFor(manifest.id)
    if (!dto) throw new AppError('PET_RESOURCE_NOT_FOUND')
    return dto
  }

  function handles(): readonly ToolHandle[] {
    return currentRows().map((row) => {
      const manifest = customToolManifestSchema.parse(JSON.parse(row.manifest_json) as unknown)
      const converted = convertMcpInputSchema(manifest.inputSchema)
      if (!converted.ok) {
        throw new AppError('REQUEST_INVALID', { reason: converted.reason })
      }
      return defineTool(
        {
          id: `custom.${manifest.id}`,
          version: manifest.version,
          description: manifest.description,
          inputSchema: converted.schema,
          outputSchema: z.unknown(),
          parametersJson: converted.parametersJson,
          sideEffect: manifest.sideEffect,
          approval: manifest.approval,
          proof: 'none',
          timeoutMs: manifest.execution.timeoutMs,
          maxOutputBytes: MAX_OUTPUT_BYTES,
          concurrency: 'exclusive'
        },
        async (input, context) => {
          const headers: Record<string, string> = {}
          for (const [name, reference] of Object.entries(manifest.execution.headers)) {
            headers[name] = await secrets.resolve(reference.slice('secret:'.length))
          }
          const url = new URL(manifest.execution.url)
          let body: string | undefined
          if (manifest.execution.method === 'GET') {
            for (const [key, value] of Object.entries(input)) {
              if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
                url.searchParams.set(key, String(value))
              }
            }
          } else {
            body = JSON.stringify(input)
            headers['content-type'] = 'application/json'
          }
          const controller = new AbortController()
          const signal = AbortSignal.any([context.signal, controller.signal])
          const timer = setTimeout(
            () => controller.abort(new Error('CUSTOM_TOOL_TIMEOUT')),
            manifest.execution.timeoutMs
          )
          try {
            const response = await fetchImpl(url, {
              method: manifest.execution.method,
              headers,
              signal,
              ...(body === undefined ? {} : { body })
            })
            if (!response.ok) throw new Error('CUSTOM_TOOL_HTTP_ERROR')
            const text = await response.text()
            if (Buffer.byteLength(text, 'utf8') > MAX_OUTPUT_BYTES) {
              throw new Error('CUSTOM_TOOL_OUTPUT_TOO_LARGE')
            }
            return JSON.parse(text) as unknown
          } finally {
            clearTimeout(timer)
          }
        }
      )
    })
  }

  return {
    preview,
    async commit(input) {
      const values = Array.isArray(input) ? input : [input]
      const results: CustomToolDto[] = []
      for (const value of values) results.push(await commitOne(value))
      return results
    },
    list() {
      return currentRows()
        .map((row) => dtoFor(row.id))
        .filter((row): row is CustomToolDto => row !== null)
    },
    async delete(id) {
      const now = clock.now()
      const updated = db
        .prepare(
          `update custom_tools set status = 'deleted', row_version = row_version + 1, updated_at = ?
           where id = ? and status <> 'deleted'`
        )
        .run(now, id)
      if (updated.changes !== 1) throw new AppError('PET_RESOURCE_NOT_FOUND')
    },
    currentHandles: handles
  }
}
