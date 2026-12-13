import type Database from 'better-sqlite3'
import {
  isId,
  newId,
  characterBriefContentSchema,
  petDtoSchema,
  type CreatePetFromBuildInput,
  type CreatePetFromImportInput,
  type PetDto,
  type PetEligibleModelDto,
  type PetListResponse,
  type UpdatePetInput
} from '@agent2live/contracts'
import { AppError } from '../../platform/errors'
import type { EventStore } from '../../platform/events/store'
import type { AuditService } from '../../platform/services/audit'
import type { Clock } from '../../platform/services/clock'
import { withEvents, type EventBuffer } from '../../platform/services/events-buffer'
import type { RequestIds } from '../../platform/services/request-ids'
import type { CharacterBriefService, CharacterService } from '../character'
import { createRuntimeBinding } from './bindings'
import { compilePersonaSnapshot } from './persona'

interface PetRow {
  id: string
  name: string
  character_id: string
  active_model_id: string | null
  avatar_asset_id: string | null
  window_config_json: string
  enabled: number
  last_started_at: number | null
  deleted_at: number | null
  created_at: number
  updated_at: number
  row_version: number
}

interface BuildArtifactRow {
  build_id: string
  version_id: string
  live2d_project_id: string
  character_id: string
  stage: string
  version_row_version: number
  build_status: string
  artifact_id: string
  content_digest: string
}

interface EligibleModelRow {
  build_id: string
  artifact_id: string
  character_id: string
  character_name: string
  source_kind: 'binder' | 'external_import'
  released_at: number
  preview_asset_id: string | null
}

interface ImportRow {
  import_id: string
  artifact_id: string
  display_name: string
  status: string
}

interface CreatePetInput {
  ids: RequestIds
  characterId: string
  name: string
  artifactId: string
  artifactHash: string
  avatarAssetId: string | null
  brief: ReturnType<CharacterBriefService['get']>
  build?: BuildArtifactRow
}

const DEFAULT_WINDOW = {
  x: 0,
  y: 0,
  displayId: -1,
  scale: 1,
  clickThrough: false
}

export interface PetServiceDeps {
  db: Database.Database
  clock: Clock
  events: EventStore
  audit: AuditService
  characters: CharacterService
  briefs: CharacterBriefService
}

function toPetDto(row: PetRow): PetDto {
  if (row.active_model_id === null) {
    throw new AppError('PET_MODEL_NOT_READY', { reason: 'pet has no active model' })
  }
  return petDtoSchema.parse({
    id: row.id,
    name: row.name,
    characterId: row.character_id,
    avatarAssetId: row.avatar_asset_id,
    activeModelId: row.active_model_id,
    window: JSON.parse(row.window_config_json),
    enabled: row.enabled === 1,
    lastStartedAt: row.last_started_at,
    rowVersion: row.row_version,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  })
}

function safeName(value: string, fallback: string): string {
  const trimmed = value.trim().slice(0, 100)
  return trimmed.length > 0 ? trimmed : fallback
}

/** 桌宠实例只拥有模型、人格、窗口和绑定的稳定关联；运行状态由 launch 推进。 */
export class PetService {
  constructor(private readonly deps: PetServiceDeps) {}

  list(): PetListResponse {
    const rows = this.deps.db
      .prepare(
        `select * from pets
         where deleted_at is null
         order by enabled desc, last_started_at desc, created_at asc, id asc`
      )
      .all() as PetRow[]
    return { items: rows.map(toPetDto) }
  }

  listEligibleModels(): { items: PetEligibleModelDto[] } {
    const rows = this.deps.db
      .prepare(
        `select b.id as build_id, a.id as artifact_id, c.id as character_id,
                c.title as character_name, b.source_kind,
                coalesce(b.finished_at, b.created_at) as released_at,
                av.artwork_asset_id as preview_asset_id
         from model_builds b
         join model_artifacts a on a.model_build_id = b.id
         join live2d_project_versions v on v.id = b.live2d_project_version_id
         join live2d_projects p on p.id = v.live2d_project_id
         join art_projects ap on ap.id = p.art_project_id
         join characters c on c.id = ap.character_id
         left join art_versions av on av.id = v.source_art_version_id
         where b.status = 'handoff_ready' and c.deleted_at is null
         order by released_at desc, b.id desc`
      )
      .all() as EligibleModelRow[]
    return {
      items: rows.map((row) => ({
        buildId: row.build_id,
        artifactId: row.artifact_id,
        characterId: row.character_id,
        characterName: row.character_name,
        sourceKind: row.source_kind,
        releasedAt: row.released_at,
        previewAssetId: row.preview_asset_id,
        available: true
      }))
    }
  }

  get(id: string): PetDto {
    if (!isId('pet', id)) throw new AppError('RESOURCE_NOT_FOUND', { resource: 'pet' })
    const row = this.deps.db.prepare('select * from pets where id = ? and deleted_at is null').get(id) as
      | PetRow
      | undefined
    if (!row) throw new AppError('RESOURCE_NOT_FOUND', { resource: 'pet' })
    return toPetDto(row)
  }

  createFromBuild(input: CreatePetFromBuildInput, ids: RequestIds): PetDto {
    if (!isId('character', input.characterId)) {
      throw new AppError('RESOURCE_NOT_FOUND', { resource: 'character' })
    }
    if (!isId('modelBuild', input.buildId)) {
      throw new AppError('RESOURCE_NOT_FOUND', { resource: 'modelBuild' })
    }
    const build = this.buildArtifact(input.buildId)
    if (build.build_status !== 'handoff_ready') {
      throw new AppError('PET_MODEL_NOT_READY', { reason: 'model build is not handoff ready' })
    }
    if (build.character_id !== input.characterId) {
      throw new AppError('REQUEST_INVALID', { reason: 'model build does not belong to character' })
    }
    const character = this.deps.characters.get(input.characterId)
    const briefId = this.deps.briefs.list(input.characterId).activeVersionId
    if (briefId === null) {
      throw new AppError('CHARACTER_BRIEF_NOT_FOUND', {})
    }
    const brief = this.deps.briefs.get(briefId)
    const preview = this.deps.db
      .prepare(
        `select av.artwork_asset_id as asset_id
         from live2d_project_versions v
         join art_versions av on av.id = v.source_art_version_id
         where v.id = ?`
      )
      .get(build.version_id) as { asset_id: string | null } | undefined
    return this.createPet({
      ids,
      characterId: input.characterId,
      name: safeName(input.name ?? character.title, character.title),
      artifactId: build.artifact_id,
      artifactHash: build.content_digest,
      avatarAssetId: preview?.asset_id ?? null,
      brief,
      build
    })
  }

  createFromImport(input: CreatePetFromImportInput, ids: RequestIds): PetDto {
    if (!isId('petModelImport', input.importId)) {
      throw new AppError('RESOURCE_NOT_FOUND', { resource: 'petModelImport' })
    }
    const imported = this.deps.db
      .prepare(
        `select id as import_id, artifact_id, display_name, status
         from pet_model_imports where id = ?`
      )
      .get(input.importId) as ImportRow | undefined
    if (!imported || imported.status !== 'validated') {
      throw new AppError('PET_MODEL_IMPORT_INVALID', { reason: 'pet model import is not validated' })
    }
    if (input.characterId !== undefined && !isId('character', input.characterId)) {
      throw new AppError('RESOURCE_NOT_FOUND', { resource: 'character' })
    }
    const artifact = this.deps.db
      .prepare('select content_digest from model_artifacts where id = ?')
      .get(imported.artifact_id) as { content_digest: string } | undefined
    if (!artifact) throw new AppError('RESOURCE_NOT_FOUND', { resource: 'modelArtifact' })
    const displayName = safeName(input.name ?? imported.display_name, 'Imported model')
    if (input.characterId === undefined) {
      return this.createPetWithImportedCharacter(input, imported, artifact.content_digest, displayName, ids)
    }
    const character = this.deps.characters.get(input.characterId)
    const activeBriefId = this.deps.briefs.list(input.characterId).activeVersionId
    if (activeBriefId === null) {
      throw new AppError('CHARACTER_BRIEF_NOT_FOUND', {})
    }
    return this.createPet({
      ids,
      characterId: input.characterId,
      name: safeName(input.name ?? imported.display_name, character.title),
      artifactId: imported.artifact_id,
      artifactHash: artifact.content_digest,
      avatarAssetId: null,
      brief: this.deps.briefs.get(activeBriefId)
    })
  }

  update(id: string, input: UpdatePetInput, ifMatch: number, ids: RequestIds): PetDto {
    return withEvents(this.deps.db, this.deps.events, (events) => {
      const current = this.get(id)
      const now = this.deps.clock.now()
      const name = input.name ?? current.name
      const window = input.window ?? current.window
      const changed = this.deps.db
        .prepare(
          `update pets
           set name = ?, window_config_json = ?, updated_at = ?, row_version = row_version + 1
           where id = ? and row_version = ? and deleted_at is null`
        )
        .run(name, JSON.stringify(window), now, id, ifMatch)
      if (changed.changes !== 1) {
        throw new AppError('ROW_VERSION_CONFLICT', { expected: ifMatch })
      }
      const updated = this.get(id)
      this.audit(ids, 'pet.updated', id, { rowVersion: updated.rowVersion })
      events.append({
        type: 'pet.updated',
        scopeKind: 'pet',
        scopeId: id,
        payload: { petId: id, rowVersion: updated.rowVersion },
        requestId: ids.requestId,
        traceId: ids.traceId
      })
      return updated
    })
  }

  softDelete(id: string, ifMatch: number, ids: RequestIds): void {
    withEvents(this.deps.db, this.deps.events, (events) => {
      const current = this.get(id)
      if (current.enabled) {
        throw new AppError('REQUEST_INVALID', { reason: 'enabled pet cannot be deleted' })
      }
      const now = this.deps.clock.now()
      const changed = this.deps.db
        .prepare(
          `update pets
           set deleted_at = ?, updated_at = ?, row_version = row_version + 1
           where id = ? and row_version = ? and deleted_at is null`
        )
        .run(now, now, id, ifMatch)
      if (changed.changes !== 1) {
        throw new AppError('ROW_VERSION_CONFLICT', { expected: ifMatch })
      }
      this.audit(ids, 'pet.deleted', id, {})
      events.append({
        type: 'pet.deleted',
        scopeKind: 'pet',
        scopeId: id,
        payload: { petId: id },
        requestId: ids.requestId,
        traceId: ids.traceId
      })
    })
  }

  private buildArtifact(buildId: string): BuildArtifactRow {
    const row = this.deps.db
      .prepare(
        `select b.id as build_id, b.live2d_project_version_id as version_id,
                v.live2d_project_id, p.art_project_id, ap.character_id,
                v.stage, v.row_version as version_row_version,
                b.status as build_status, a.id as artifact_id, a.content_digest
         from model_builds b
         join live2d_project_versions v on v.id = b.live2d_project_version_id
         join live2d_projects p on p.id = v.live2d_project_id
         join art_projects ap on ap.id = p.art_project_id
         join model_artifacts a on a.model_build_id = b.id
         where b.id = ?`
      )
      .get(buildId) as BuildArtifactRow | undefined
    if (!row) throw new AppError('PET_MODEL_NOT_READY', { reason: 'model build is unavailable' })
    return row
  }

  private createPet(input: CreatePetInput): PetDto {
    return withEvents(this.deps.db, this.deps.events, (events) => this.createPetRecords(input, events))
  }

  private createPetWithImportedCharacter(
    input: CreatePetFromImportInput,
    imported: ImportRow,
    artifactHash: string,
    displayName: string,
    ids: RequestIds
  ): PetDto {
    return withEvents(this.deps.db, this.deps.events, (events) => {
      const character = this.deps.characters.createWithEvents({ title: displayName }, ids, events)
      const brief = this.deps.briefs.createWithEvents(
        character.id,
        {
          content: characterBriefContentSchema.parse({
            schemaVersion: 'character-brief/1',
            identity: { fullName: displayName },
            notes: '由外部 Live2D 模型导入创建'
          }),
          sourceKind: 'imported'
        },
        ids,
        events
      )
      return this.createPetRecords(
        {
          ids,
          characterId: character.id,
          name: safeName(input.name ?? imported.display_name, character.title),
          artifactId: imported.artifact_id,
          artifactHash,
          avatarAssetId: null,
          brief
        },
        events
      )
    })
  }

  private createPetRecords(input: CreatePetInput, events: EventBuffer): PetDto {
    const petId = newId('pet')
    const personaId = newId('personaVersion')
    const now = this.deps.clock.now()
    const persona = compilePersonaSnapshot(input.brief)
    this.insertPetRows(input, petId, personaId, now, persona)
    this.markModelHandedOff(input, now, events)
    this.appendCreated(input, petId, events)
    return this.get(petId)
  }

  private insertPetRows(
    input: CreatePetInput,
    petId: string,
    personaId: string,
    now: number,
    persona: ReturnType<typeof compilePersonaSnapshot>
  ): void {
    this.deps.db
      .prepare(
        `insert into pets
         (id, name, character_id, active_model_id, avatar_asset_id, window_config_json,
          enabled, last_started_at, deleted_at, created_at, updated_at, row_version)
         values (?, ?, ?, null, ?, ?, 0, null, null, ?, ?, 1)`
      )
      .run(
        petId,
        input.name,
        input.characterId,
        input.avatarAssetId,
        JSON.stringify(DEFAULT_WINDOW),
        now,
        now
      )
    this.deps.db
      .prepare(
        `insert into persona_versions
         (id, pet_id, model_artifact_id, character_brief_version_id,
          overrides_json, persona_json, prompt_hash, created_at)
         values (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        personaId,
        petId,
        input.artifactId,
        input.brief.id,
        persona.overridesJson,
        persona.personaJson,
        persona.promptHash,
        now
      )
    createRuntimeBinding({
      db: this.deps.db,
      petId,
      artifactId: input.artifactId,
      personaVersionId: personaId,
      now
    })
    this.deps.db
      .prepare(
        `update pets
         set active_model_id = ?, updated_at = ?, row_version = row_version + 1
         where id = ?`
      )
      .run(input.artifactId, now, petId)
  }

  private markModelHandedOff(input: CreatePetInput, now: number, events: EventBuffer): void {
    this.deps.db
      .prepare(
        `update model_artifacts
         set handed_off_at = coalesce(handed_off_at, ?), handoff_target = 'pet'
         where id = ?`
      )
      .run(now, input.artifactId)
    if (input.build === undefined || input.build.stage === 'handed_off') return
    const changed = this.deps.db
      .prepare(
        `update live2d_project_versions
         set stage = 'handed_off', updated_at = ?, row_version = row_version + 1
         where id = ? and row_version = ?`
      )
      .run(now, input.build.version_id, input.build.version_row_version)
    if (changed.changes !== 1) {
      throw new AppError('ROW_VERSION_CONFLICT', { expected: input.build.version_row_version })
    }
    events.append({
      type: 'live2d.stage.changed',
      scopeKind: 'project',
      scopeId: input.build.live2d_project_id,
      payload: {
        live2dProjectId: input.build.live2d_project_id,
        versionId: input.build.version_id,
        fromStage: input.build.stage,
        toStage: 'handed_off'
      },
      requestId: input.ids.requestId,
      traceId: input.ids.traceId
    })
  }

  private appendCreated(input: CreatePetInput, petId: string, events: EventBuffer): void {
    this.audit(input.ids, 'pet.created', petId, {
      characterId: input.characterId,
      artifactId: input.artifactId,
      artifactHash: input.artifactHash
    })
    events.append({
      type: 'pet.created',
      scopeKind: 'pet',
      scopeId: petId,
      payload: { petId, artifactId: input.artifactId, characterId: input.characterId },
      requestId: input.ids.requestId,
      traceId: input.ids.traceId
    })
  }

  private audit(
    ids: RequestIds,
    action: string,
    petId: string,
    metadata: Record<string, string | number | boolean | null>
  ): void {
    this.deps.audit.append({
      actor: { kind: 'local-user' },
      action,
      targetType: 'pet',
      targetId: petId,
      outcome: 'success',
      requestId: ids.requestId,
      traceId: ids.traceId,
      metadata
    })
  }
}
