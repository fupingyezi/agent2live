import type Database from 'better-sqlite3'
import {
  hashCanonical,
  skillManifestSchema,
  type McpConnectionStatus,
  type McpTransport,
  type PetExtensionItem,
  type PetExtensionKind,
  type PetResourceStatus
} from '@agent2live/contracts'

interface CatalogOptions {
  db: Database.Database
  builtinMcpServerIds: readonly string[]
  builtinSkillIds: readonly string[]
}

interface McpServerRow {
  id: string
  name: string
  transport: McpTransport
  source: 'builtin' | 'custom'
  config_json: string
  connection_status: McpConnectionStatus
  lifecycle: 'active' | 'deleted'
  row_version: number
}

interface CustomToolRow {
  id: string
  version: string
  name: string
  description: string
  content_hash: string
  approval: 'never' | 'policy' | 'always'
  status: 'ready' | 'invalid' | 'deleted'
  row_version: number
}

interface SkillRow {
  id: string
  version: string
  hash: string
  manifest_json: string
  status: 'active' | 'pending_reapproval'
  source: 'builtin' | 'custom'
  included_in_pet: number
}

interface SettingRow {
  extension_kind: PetExtensionKind
  extension_id: string
  version: string
  content_hash: string
  enabled: number
  row_version: number
}

export interface PetExtensionCatalog {
  list(): Promise<PetExtensionItem[]>
  find(kind: PetExtensionKind, id: string): Promise<PetExtensionItem | null>
  contentHash(kind: PetExtensionKind, id: string): Promise<string | null>
  settingRowVersion(kind: PetExtensionKind, id: string, version: string): Promise<number>
}

function settingKey(kind: PetExtensionKind, id: string, version: string): string {
  return `${kind}\0${id}\0${version}`
}

function mcpStatus(status: McpConnectionStatus): PetResourceStatus {
  switch (status) {
    case 'connected':
      return 'ready'
    case 'needs_auth':
      return 'reauthorization_required'
    case 'pending':
      return 'needs_test'
    case 'failed':
      return 'unavailable'
  }
}

function mcpContentHash(row: McpServerRow): string {
  let config: unknown
  try {
    config = JSON.parse(row.config_json)
  } catch {
    config = row.config_json
  }
  return hashCanonical({
    transport: row.transport,
    config
  })
}

export function createPetExtensionCatalog(options: CatalogOptions): PetExtensionCatalog {
  const { db } = options
  const builtinMcpServerIds = new Set(options.builtinMcpServerIds)
  const builtinSkillIds = new Set(options.builtinSkillIds)

  function settings(): Map<string, SettingRow> {
    const rows = db
      .prepare('select * from pet_extension_settings')
      .all() as SettingRow[]
    return new Map(rows.map((row) => [settingKey(row.extension_kind, row.extension_id, row.version), row]))
  }

  function customTools(): PetExtensionItem[] {
    const rows = db
      .prepare(
        `select t.id, v.version, v.name, v.description, v.content_hash, v.approval,
                t.status, t.row_version
         from custom_tools t
         join custom_tool_versions v on v.id = t.current_version_id
         where t.status <> 'deleted'
         order by t.id asc`
      )
      .all() as CustomToolRow[]
    const enabled = settings()
    return rows.map((row) => {
      const itemSetting = enabled.get(settingKey('tool', row.id, row.version))
      const isEnabled = Boolean(
        itemSetting?.enabled === 1 && itemSetting.content_hash === row.content_hash
      )
      const status: PetResourceStatus =
        itemSetting !== undefined && itemSetting.content_hash !== row.content_hash
          ? 'reauthorization_required'
          : row.status === 'invalid'
            ? 'unavailable'
            : 'ready'
      return {
        id: row.id,
        extensionKind: 'tool',
        source: 'custom',
        name: row.name,
        description: row.description,
        version: row.version,
        contentHash: row.content_hash,
        status,
        enabled: isEnabled,
        readOnly: false,
        rowVersion: itemSetting?.row_version ?? row.row_version,
        approval: row.approval
      }
    })
  }

  function mcpServers(): PetExtensionItem[] {
    const rows = db
      .prepare(
        `select id, name, transport, source, config_json, connection_status, lifecycle, row_version
         from mcp_servers where lifecycle = 'active' order by id asc`
      )
      .all() as McpServerRow[]
    const enabled = settings()
    const items: PetExtensionItem[] = []
    for (const row of rows) {
      if (row.source === 'builtin' && !builtinMcpServerIds.has(row.id)) continue
      const contentHash = mcpContentHash(row)
      const itemSetting = enabled.get(settingKey('mcp', row.id, ''))
      const hashMatches = itemSetting?.content_hash === contentHash
      const isEnabled =
        row.source === 'builtin'
          ? row.connection_status === 'connected'
          : Boolean(itemSetting?.enabled === 1 && hashMatches)
      const status: PetResourceStatus =
        itemSetting !== undefined && !hashMatches
          ? 'reauthorization_required'
          : mcpStatus(row.connection_status)
      items.push({
        id: row.id,
        extensionKind: 'mcp',
        source: row.source,
        name: row.name,
        description: 'MCP 服务',
        transport: row.transport,
        connectionStatus: row.connection_status,
        toolCount: (
          db.prepare('select count(*) as count from mcp_tools where server_id = ?').get(row.id) as {
            count: number
          }
        ).count,
        contentHash,
        status,
        enabled: isEnabled,
        readOnly: row.source === 'builtin',
        rowVersion: itemSetting?.row_version ?? row.row_version
      })
    }
    return items
  }

  function skills(): PetExtensionItem[] {
    const rows = db
      .prepare(
        `select id, version, hash, manifest_json, status, source, included_in_pet
         from agent_skills order by id asc, version asc`
      )
      .all() as SkillRow[]
    const enabled = settings()
    const items: PetExtensionItem[] = []
    for (const row of rows) {
      if (row.source === 'builtin' && !builtinSkillIds.has(row.id)) continue
      if (row.source === 'custom' && row.included_in_pet !== 1) continue
      const manifest = skillManifestSchema.safeParse(JSON.parse(row.manifest_json) as unknown)
      if (!manifest.success) continue
      const itemSetting = enabled.get(settingKey('skill', row.id, row.version))
      const hashMatches = itemSetting?.content_hash === row.hash
      const status: PetResourceStatus =
        row.status === 'pending_reapproval' || (itemSetting !== undefined && !hashMatches)
          ? 'reauthorization_required'
          : 'ready'
      items.push({
        id: row.id,
        extensionKind: 'skill',
        source: row.source,
        name: manifest.data.title,
        description: manifest.data.description ?? '',
        version: row.version,
        contentHash: row.hash,
        status,
        enabled:
          row.source === 'builtin'
            ? status === 'ready'
            : Boolean(itemSetting?.enabled === 1 && hashMatches),
        readOnly: row.source === 'builtin',
        rowVersion: itemSetting?.row_version ?? 1,
        fileCount: 0,
        allowedToolCount: manifest.data.allowedTools.length
      })
    }
    return items
  }

  async function list(): Promise<PetExtensionItem[]> {
    return [...customTools(), ...mcpServers(), ...skills()]
  }

  return {
    list,
    async find(kind, id) {
      return (await list()).find((item) => item.extensionKind === kind && item.id === id) ?? null
    },
    async contentHash(kind, id) {
      return (await list()).find((item) => item.extensionKind === kind && item.id === id)
        ?.contentHash ?? null
    },
    async settingRowVersion(kind, id, version) {
      const row = db
        .prepare(
          `select row_version from pet_extension_settings
           where extension_kind = ? and extension_id = ? and version = ?`
        )
        .get(kind, id, version) as { row_version: number } | undefined
      return row?.row_version ?? 0
    }
  }
}
