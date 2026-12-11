import type Database from 'better-sqlite3'
import {
  extensionEnableInputSchema,
  type ExtensionEnableInput,
  type PetExtensionItem,
  type PetExtensionKind
} from '@agent2live/contracts'
import { AppError } from '../../platform/errors'
import type { Clock } from '../../platform/services/clock'
import {
  createPetExtensionCatalog,
  type PetExtensionCatalog
} from './pet-extension-catalog'

export const PET_BUILTIN_MCP_SERVER_IDS: readonly string[] = []
export const PET_BUILTIN_SKILL_IDS: readonly string[] = []

export interface ExtensionManagementService {
  list(): Promise<PetExtensionItem[]>
  update(
    kind: PetExtensionKind,
    id: string,
    input: ExtensionEnableInput,
    expectedRowVersion: number
  ): Promise<PetExtensionItem>
}

export interface ExtensionManagementServiceOptions {
  db: Database.Database
  clock: Clock
  builtinMcpServerIds?: readonly string[]
  builtinSkillIds?: readonly string[]
}

function policyCapabilityFor(kind: PetExtensionKind, item: PetExtensionItem): string {
  if (kind === 'skill') return 'pet'
  if (kind === 'mcp') return item.extensionKind === 'mcp' && item.transport !== 'stdio' ? 'network' : 'commands'
  return 'network'
}

export function createExtensionManagementService(
  options: ExtensionManagementServiceOptions
): ExtensionManagementService {
  const { db, clock } = options
  const catalog = createPetExtensionCatalog({
    db,
    builtinMcpServerIds: options.builtinMcpServerIds ?? PET_BUILTIN_MCP_SERVER_IDS,
    builtinSkillIds: options.builtinSkillIds ?? PET_BUILTIN_SKILL_IDS
  })

  function isBuiltin(kind: PetExtensionKind, id: string): boolean {
    if (kind === 'tool') return false
    if (kind === 'mcp') {
      return Boolean(
        db
          .prepare("select 1 from mcp_servers where id = ? and source = 'builtin'")
          .get(id)
      )
    }
    return Boolean(
      db.prepare("select 1 from agent_skills where id = ? and source = 'builtin'").get(id)
    )
  }

  function permissionDecision(capability: string): string {
    const row = db
      .prepare('select decision from permission_policies where capability = ?')
      .get(capability) as { decision: string } | undefined
    return row?.decision ?? 'deny'
  }

  async function update(
    kind: PetExtensionKind,
    id: string,
    rawInput: ExtensionEnableInput,
    expectedRowVersion: number
  ): Promise<PetExtensionItem> {
    const input = extensionEnableInputSchema.parse(rawInput)
    const item = await catalog.find(kind, id)
    if (!item) {
      if (isBuiltin(kind, id)) throw new AppError('PET_RESOURCE_SCOPE_DENIED')
      throw new AppError('PET_RESOURCE_NOT_FOUND')
    }
    if (item.readOnly) throw new AppError('PET_RESOURCE_SCOPE_DENIED')
    if (item.contentHash !== input.contentHash) throw new AppError('PET_RESOURCE_HASH_CHANGED')

    const version = input.version ?? (item.extensionKind === 'mcp' ? '' : item.version)
    const currentRowVersion = await catalog.settingRowVersion(kind, id, version)
    if (currentRowVersion !== expectedRowVersion) {
      throw new AppError('RESOURCE_STALE', {
        expected: String(expectedRowVersion),
        actual: String(currentRowVersion)
      })
    }
    if (input.enabled) {
      if (item.status !== 'ready') throw new AppError('PET_RESOURCE_DISABLED')
      if (permissionDecision(policyCapabilityFor(kind, item)) === 'deny') {
        throw new AppError('PET_RESOURCE_DISABLED')
      }
    }

    const now = clock.now()
    db.prepare(
      `insert into pet_extension_settings
         (extension_kind, extension_id, version, content_hash, enabled, row_version, updated_at)
       values (?, ?, ?, ?, ?, 1, ?)
       on conflict(extension_kind, extension_id, version) do update set
         content_hash = excluded.content_hash,
         enabled = excluded.enabled,
         row_version = pet_extension_settings.row_version + 1,
         updated_at = excluded.updated_at`
    ).run(kind, id, version, input.contentHash, input.enabled ? 1 : 0, now)

    const updated = await catalog.find(kind, id)
    if (!updated) throw new AppError('PET_RESOURCE_NOT_FOUND')
    return updated
  }

  return { list: () => catalog.list(), update }
}
