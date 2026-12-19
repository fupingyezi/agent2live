import type Database from 'better-sqlite3'
import {
  isId,
  newId,
  petDtoSchema,
  petLaunchDtoSchema,
  petRuntimeDtoSchema,
  type PetDto,
  type PetLaunchDto,
  type PetLaunchStartResult,
  type PetModelUpdateStartResult,
  type PetRuntimeDto
} from '@agent2live/contracts'
import { AppError } from '../../platform/errors'
import type { EventStore } from '../../platform/events/store'
import type { AuditService } from '../../platform/services/audit'
import type { Clock } from '../../platform/services/clock'
import { withEvents, type EventBuffer } from '../../platform/services/events-buffer'
import type { RequestIds } from '../../platform/services/request-ids'
import type { ModelPreviewService } from '../live2d'
import type { Live2DHandoffVersion } from './handoff'
import { markArtifactHandedOff, markVersionHandedOff } from './handoff'
import { latestModelArtifact, modelUpdateAvailable, type ModelType } from './models'
import type { PetService } from './pets'
import { readPersonaView } from './persona-view'

const LAUNCH_TTL_MS = 30_000

export interface PetLaunchProof {
  artifactHash: string
  idleReady: boolean
}

export interface PetLaunchServiceDeps {
  db: Database.Database
  clock: Clock
  events: EventStore
  audit: AuditService
  pets: PetService
  previews: Pick<ModelPreviewService, 'getByArtifact'>
}

type LaunchKind = 'activate' | 'update'

interface LaunchRow {
  id: string
  pet_id: string
  binding_id: string
  artifact_id: string
  artifact_hash: string
  status: 'pending' | 'committed' | 'failed' | 'expired'
  expires_at: number
  error_code: string | null
  created_at: number
  committed_at: number | null
  result_json: string | null
  updated_at: number
  row_version: number
  expected_enabled_pet_id: string | null
  expected_enabled_row_version: number | null
  kind: LaunchKind
  from_artifact_id: string | null
  to_artifact_id: string | null
}

interface ActivePetRow {
  id: string
  row_version: number
}

interface LaunchBindingRow {
  binding_id: string
  artifact_id: string
  artifact_hash: string
}

interface RuntimeRow extends LaunchRow {
  persona_version_id: string
  persona_json: string
  window_config_json: string
  motion_map_json: string
  model_type: ModelType
  model_id: string
}

interface RuntimeSnapshotRow {
  pet_id: string
  binding_id: string
  artifact_id: string
  artifact_hash: string
  persona_version_id: string
  persona_json: string
  window_config_json: string
  motion_map_json: string
  model_type: ModelType
  model_id: string
}

interface PetUpdateRow {
  model_type: ModelType
  model_id: string
  active_model_id: string | null
  enabled: number
}

function toLaunchDto(row: LaunchRow): PetLaunchDto {
  return petLaunchDtoSchema.parse({
    id: row.id,
    petId: row.pet_id,
    artifactId: row.artifact_id,
    bindingId: row.binding_id,
    status: row.status,
    errorCode: row.error_code,
    expiresAt: row.expires_at,
    createdAt: row.created_at,
    finishedAt: row.committed_at
  })
}

/** 模型装载成功的提交以启动前的 active Pet 快照做 CAS，失败不会触碰当前运行实例。 */
export class PetLaunchService {
  constructor(private readonly deps: PetLaunchServiceDeps) {}

  start(petId: string, ids: RequestIds): PetLaunchStartResult {
    this.deps.pets.get(petId)
    const binding = this.requireBinding(petId)
    const now = this.deps.clock.now()
    this.expirePending(petId, now)
    const existing = this.pendingLaunch(petId)
    if (existing !== null) {
      if (existing.kind === 'activate') {
        return { launchId: existing.id, expiresAt: existing.expires_at }
      }
      throw new AppError('PET_LAUNCH_CONFLICT', { petId, reason: 'launch_in_progress' })
    }

    return withEvents(this.deps.db, this.deps.events, (events) => {
      const active = this.activePet()
      const launchId = newId('petLaunch')
      const expiresAt = now + LAUNCH_TTL_MS
      this.deps.db
        .prepare(
          `insert into pet_launches
           (id, pet_id, binding_id, artifact_hash, status, expires_at, error_code,
            created_at, committed_at, updated_at, row_version,
            expected_enabled_pet_id, expected_enabled_row_version,
            kind, from_artifact_id, to_artifact_id)
           values (?, ?, ?, ?, 'pending', ?, null, ?, null, ?, 1, ?, ?, 'activate', null, ?)`
        )
        .run(
          launchId,
          petId,
          binding.binding_id,
          binding.artifact_hash,
          expiresAt,
          now,
          now,
          active?.id ?? null,
          active?.row_version ?? null,
          binding.artifact_id
        )
      this.deps.audit.append({
        actor: { kind: 'local-user' },
        action: 'pet.launch.started',
        targetType: 'pet',
        targetId: petId,
        outcome: 'success',
        requestId: ids.requestId,
        traceId: ids.traceId,
        metadata: { launchId, artifactId: binding.artifact_id }
      })
      events.append({
        type: 'pet.launch.started',
        scopeKind: 'pet',
        scopeId: petId,
        payload: { petId, launchId, artifactId: binding.artifact_id, expiresAt },
        requestId: ids.requestId,
        traceId: ids.traceId
      })
      return { launchId, expiresAt }
    })
  }

  startUpdate(petId: string, ids: RequestIds): PetModelUpdateStartResult {
    const pet = this.deps.pets.get(petId)
    const petRow = this.petUpdateRow(petId)
    const activeArtifactId = petRow?.active_model_id ?? null
    if (petRow === null || activeArtifactId === null) {
      throw new AppError('PET_MODEL_NOT_READY', { reason: 'pet has no active model' })
    }
    const latest = latestModelArtifact(this.deps.db, petRow.model_type, petRow.model_id)
    if (latest === null || latest.artifactId === activeArtifactId) {
      throw new AppError('REQUEST_INVALID', { reason: 'model update is unavailable' })
    }
    const now = this.deps.clock.now()
    this.expirePending(petId, now)
    const existing = this.pendingLaunch(petId)
    if (existing !== null) {
      if (pet.enabled && existing.kind === 'update') {
        return { kind: 'launch', launchId: existing.id, expiresAt: existing.expires_at }
      }
      throw new AppError('PET_LAUNCH_CONFLICT', { petId, reason: 'launch_in_progress' })
    }
    if (!pet.enabled) {
      return this.applyModelUpdate(petId, petRow, activeArtifactId, latest, ids)
    }
    const binding = this.requireBinding(petId)

    return withEvents(this.deps.db, this.deps.events, () => {
      const launchId = newId('petLaunch')
      const expiresAt = now + LAUNCH_TTL_MS
      this.deps.db
        .prepare(
          `insert into pet_launches
           (id, pet_id, binding_id, artifact_hash, status, expires_at, error_code,
            created_at, committed_at, updated_at, row_version,
            expected_enabled_pet_id, expected_enabled_row_version,
            kind, from_artifact_id, to_artifact_id)
           values (?, ?, ?, ?, 'pending', ?, null, ?, null, ?, 1, null, null, 'update', ?, ?)`
        )
        .run(
          launchId,
          petId,
          binding.binding_id,
          latest.contentDigest,
          expiresAt,
          now,
          now,
          activeArtifactId,
          latest.artifactId
        )
      this.deps.audit.append({
        actor: { kind: 'local-user' },
        action: 'pet.model.update.started',
        targetType: 'pet',
        targetId: petId,
        outcome: 'success',
        requestId: ids.requestId,
        traceId: ids.traceId,
        metadata: {
          launchId,
          artifactId: latest.artifactId,
          previousArtifactId: activeArtifactId
        }
      })
      return { kind: 'launch', launchId, expiresAt }
    })
  }

  async get(launchId: string): Promise<PetRuntimeDto> {
    const row = this.requireRow(launchId)
    this.expireIfNeeded(row)
    if (row.status !== 'pending' && row.status !== 'committed') {
      throw new AppError(row.status === 'expired' ? 'PET_LAUNCH_EXPIRED' : 'PET_LAUNCH_CONFLICT', {
        launchId
      })
    }
    const runtime = this.deps.db
      .prepare(
        `select l.*, b.persona_version_id, pv.persona_json, p.window_config_json,
                b.motion_map_json, p.model_type, p.model_id,
                artifact.id as artifact_id, artifact.content_digest as artifact_hash
         from pet_launches l
         join pets p on p.id = l.pet_id and p.deleted_at is null
         join runtime_bindings b on b.id = l.binding_id
           and b.pet_id = l.pet_id and b.model_type = p.model_type and b.model_id = p.model_id
         join persona_versions pv on pv.id = b.persona_version_id
         join model_artifacts artifact on artifact.id = (
           case
             when l.kind = 'update' and l.status = 'pending' then l.to_artifact_id
             else p.active_model_id
           end
         )
         where l.id = ?`
      )
      .get(launchId) as RuntimeRow | undefined
    if (!runtime) {
      throw new AppError('PET_LAUNCH_CONFLICT', { launchId, reason: 'binding_changed' })
    }
    return this.runtimeDto(runtime)
  }

  async activeRuntime(): Promise<PetRuntimeDto> {
    const runtime = this.deps.db
      .prepare(
        `select p.id as pet_id, b.id as binding_id, p.active_model_id as artifact_id,
                p.model_type, p.model_id, a.content_digest as artifact_hash,
                b.persona_version_id, pv.persona_json,
                p.window_config_json, b.motion_map_json
         from pets p
         join runtime_bindings b
           on b.pet_id = p.id and b.model_type = p.model_type and b.model_id = p.model_id
         join model_artifacts a on a.id = p.active_model_id
         join persona_versions pv on pv.id = b.persona_version_id
         where p.enabled = 1 and p.deleted_at is null
         order by p.last_started_at desc, p.id asc limit 1`
      )
      .get() as RuntimeSnapshotRow | undefined
    if (!runtime) {
      throw new AppError('PET_MODEL_NOT_READY', { reason: 'no active pet runtime' })
    }
    return this.runtimeDto(runtime)
  }

  async petRuntime(petId: string): Promise<PetRuntimeDto> {
    if (!isId('pet', petId)) throw new AppError('RESOURCE_NOT_FOUND', { resource: 'pet' })
    const pet = this.deps.db.prepare('select id from pets where id = ? and deleted_at is null').get(petId) as
      | { id: string }
      | undefined
    if (!pet) throw new AppError('RESOURCE_NOT_FOUND', { resource: 'pet' })
    const runtime = this.deps.db
      .prepare(
        `select p.id as pet_id, b.id as binding_id, p.active_model_id as artifact_id,
                p.model_type, p.model_id, a.content_digest as artifact_hash,
                b.persona_version_id, pv.persona_json,
                p.window_config_json, b.motion_map_json
         from pets p
         join runtime_bindings b
           on b.pet_id = p.id and b.model_type = p.model_type and b.model_id = p.model_id
         join model_artifacts a on a.id = p.active_model_id
         join persona_versions pv on pv.id = b.persona_version_id
         where p.id = ? and p.deleted_at is null`
      )
      .get(petId) as RuntimeSnapshotRow | undefined
    if (!runtime) {
      throw new AppError('PET_MODEL_NOT_READY', { reason: 'runtime binding is missing' })
    }
    return this.runtimeDto(runtime)
  }

  private async runtimeDto(runtime: RuntimeSnapshotRow): Promise<PetRuntimeDto> {
    const preview = await this.deps.previews.getByArtifact(runtime.artifact_id)
    const persona = readPersonaView(runtime.persona_json)
    return petRuntimeDtoSchema.parse({
      petId: runtime.pet_id,
      artifactId: runtime.artifact_id,
      artifactHash: runtime.artifact_hash,
      bindingId: runtime.binding_id,
      personaVersionId: runtime.persona_version_id,
      personaName: persona.name,
      personaSummary: persona.summary,
      modelUrl: preview.modelUrl,
      window: JSON.parse(runtime.window_config_json),
      motionMap: JSON.parse(runtime.motion_map_json),
      modelError: null,
      updateAvailable: modelUpdateAvailable(
        this.deps.db,
        runtime.model_type,
        runtime.model_id,
        runtime.artifact_id
      )
    })
  }

  private pendingLaunch(petId: string): { id: string; expires_at: number; kind: LaunchKind } | null {
    const row = this.deps.db
      .prepare(
        `select id, expires_at, kind from pet_launches
         where pet_id = ? and status = 'pending'
         order by created_at desc, id desc limit 1`
      )
      .get(petId) as { id: string; expires_at: number; kind: LaunchKind } | undefined
    return row ?? null
  }

  private petUpdateRow(petId: string): PetUpdateRow | null {
    const row = this.deps.db
      .prepare(
        'select model_type, model_id, active_model_id, enabled from pets where id = ? and deleted_at is null'
      )
      .get(petId) as PetUpdateRow | undefined
    return row ?? null
  }

  private applyModelUpdate(
    petId: string,
    petRow: PetUpdateRow,
    activeArtifactId: string,
    latest: NonNullable<ReturnType<typeof latestModelArtifact>>,
    ids: RequestIds
  ): PetModelUpdateStartResult {
    return withEvents(this.deps.db, this.deps.events, (events) => {
      const now = this.deps.clock.now()
      this.switchArtifact({
        petId,
        modelType: petRow.model_type,
        modelId: petRow.model_id,
        fromArtifactId: activeArtifactId,
        toArtifactId: latest.artifactId,
        requireEnabled: false,
        now,
        events,
        ids
      })
      const result = this.deps.pets.get(petId)
      this.appendModelUpdated({
        petId,
        artifactId: latest.artifactId,
        previousArtifactId: activeArtifactId,
        launchId: null,
        now,
        ids,
        events
      })
      return { kind: 'applied', pet: result }
    })
  }

  private switchArtifact(input: {
    petId: string
    modelType: ModelType
    modelId: string
    fromArtifactId: string
    toArtifactId: string
    requireEnabled: boolean
    now: number
    events: EventBuffer
    ids: RequestIds
  }): void {
    const enabledGuard = input.requireEnabled ? ' and enabled = 1' : ''
    const changed = this.deps.db
      .prepare(
        `update pets
         set active_model_id = ?, updated_at = ?, row_version = row_version + 1
         where id = ? and active_model_id = ? and deleted_at is null${enabledGuard}`
      )
      .run(input.toArtifactId, input.now, input.petId, input.fromArtifactId)
    if (changed.changes !== 1) {
      throw new AppError('PET_LAUNCH_CONFLICT', { petId: input.petId, reason: 'model_changed' })
    }
    const bindingChanged = this.deps.db
      .prepare(
        `update runtime_bindings
         set model_artifact_id = ?, updated_at = ?, row_version = row_version + 1
         where pet_id = ? and model_type = ? and model_id = ?`
      )
      .run(input.toArtifactId, input.now, input.petId, input.modelType, input.modelId)
    if (bindingChanged.changes !== 1) {
      throw new AppError('PET_MODEL_NOT_READY', { reason: 'runtime binding is missing' })
    }
    this.deps.db
      .prepare(
        `update memory_spaces set model_artifact_id = ?
         where pet_id = ? and model_type = ? and model_id = ?`
      )
      .run(input.toArtifactId, input.petId, input.modelType, input.modelId)
    markArtifactHandedOff(this.deps.db, input.toArtifactId, input.now)
    if (input.modelType === 'live2d') {
      const version = this.deps.db
        .prepare(
          `select v.id, v.live2d_project_id, v.stage, v.row_version
           from live2d_project_versions v
           join live2d_projects p on p.id = v.live2d_project_id
           where v.id = ?`
        )
        .get(input.modelId) as Live2DHandoffVersion | undefined
      if (version !== undefined) {
        markVersionHandedOff(this.deps.db, version, input.now, input.events, {
          requestId: input.ids.requestId,
          traceId: input.ids.traceId
        })
      }
    }
  }

  private appendModelUpdated(input: {
    petId: string
    artifactId: string
    previousArtifactId: string
    launchId: string | null
    now: number
    ids: RequestIds
    events: EventBuffer
  }): void {
    this.deps.audit.append({
      actor: { kind: 'local-user' },
      action: 'pet.model.updated',
      targetType: 'pet',
      targetId: input.petId,
      outcome: 'success',
      requestId: input.ids.requestId,
      traceId: input.ids.traceId,
      metadata: {
        artifactId: input.artifactId,
        previousArtifactId: input.previousArtifactId,
        launchId: input.launchId
      }
    })
    input.events.append({
      type: 'pet.model.updated',
      scopeKind: 'pet',
      scopeId: input.petId,
      payload: {
        petId: input.petId,
        artifactId: input.artifactId,
        previousArtifactId: input.previousArtifactId,
        launchId: input.launchId,
        updatedAt: input.now
      },
      requestId: input.ids.requestId,
      traceId: input.ids.traceId
    })
  }

  commit(launchId: string, proof: PetLaunchProof, ids: RequestIds): PetDto {
    const row = this.requireRow(launchId)
    if (row.status === 'committed') return this.committedResult(row)
    if (row.status !== 'pending') {
      throw new AppError(row.status === 'expired' ? 'PET_LAUNCH_EXPIRED' : 'PET_LAUNCH_CONFLICT', {
        launchId
      })
    }
    this.expireIfNeeded(row)
    if (row.kind === 'update') return this.commitUpdate(row, proof, launchId, ids)
    const binding = this.requireCommitBinding(row, proof, launchId)

    return withEvents(this.deps.db, this.deps.events, (events) => {
      const now = this.deps.clock.now()
      this.replaceActivePet(row, launchId, now)
      const result = this.deps.pets.get(row.pet_id)
      this.markCommitted(row, launchId, now, result)
      this.appendLaunched(row, binding, launchId, now, ids, events)
      return result
    })
  }

  private commitUpdate(row: LaunchRow, proof: PetLaunchProof, launchId: string, ids: RequestIds): PetDto {
    if (!proof.idleReady) {
      throw new AppError('PET_LAUNCH_CONFLICT', { launchId, reason: 'idle_not_ready' })
    }
    if (proof.artifactHash !== row.artifact_hash) {
      throw new AppError('PET_LAUNCH_CONFLICT', { launchId, reason: 'artifact_hash_changed' })
    }
    if (row.to_artifact_id === null || row.from_artifact_id === null) {
      throw new AppError('PET_LAUNCH_CONFLICT', { launchId, reason: 'model_changed' })
    }
    const toArtifactId = row.to_artifact_id
    const fromArtifactId = row.from_artifact_id
    return withEvents(this.deps.db, this.deps.events, (events) => {
      const now = this.deps.clock.now()
      const petRow = this.petUpdateRow(row.pet_id)
      if (petRow === null || petRow.active_model_id === null || petRow.enabled !== 1) {
        throw new AppError('PET_LAUNCH_CONFLICT', { launchId, reason: 'pet_not_active' })
      }
      if (petRow.active_model_id !== fromArtifactId) {
        throw new AppError('PET_LAUNCH_CONFLICT', { launchId, reason: 'model_changed' })
      }
      const binding = this.deps.db
        .prepare(
          `select id from runtime_bindings
           where id = ? and pet_id = ? and model_type = ? and model_id = ?`
        )
        .get(row.binding_id, row.pet_id, petRow.model_type, petRow.model_id) as { id: string } | undefined
      if (!binding) {
        throw new AppError('PET_LAUNCH_CONFLICT', { launchId, reason: 'binding_changed' })
      }
      this.switchArtifact({
        petId: row.pet_id,
        modelType: petRow.model_type,
        modelId: petRow.model_id,
        fromArtifactId,
        toArtifactId,
        requireEnabled: true,
        now,
        events,
        ids
      })
      const result = this.deps.pets.get(row.pet_id)
      this.markCommitted(row, launchId, now, result)
      this.appendModelUpdated({
        petId: row.pet_id,
        artifactId: toArtifactId,
        previousArtifactId: fromArtifactId,
        launchId,
        now,
        ids,
        events
      })
      return result
    })
  }

  deactivate(petId: string, ifMatch: number, ids: RequestIds): PetDto {
    return withEvents(this.deps.db, this.deps.events, (events) => {
      const current = this.deps.pets.get(petId)
      if (!current.enabled) {
        throw new AppError('PET_LAUNCH_CONFLICT', { petId, reason: 'pet_not_active' })
      }
      if (current.rowVersion !== ifMatch) {
        throw new AppError('ROW_VERSION_CONFLICT', {
          expected: ifMatch,
          actual: current.rowVersion
        })
      }
      const now = this.deps.clock.now()
      const changed = this.deps.db
        .prepare(
          `update pets
           set enabled = 0, updated_at = ?, row_version = row_version + 1
           where id = ? and enabled = 1 and row_version = ? and deleted_at is null`
        )
        .run(now, petId, ifMatch)
      if (changed.changes !== 1) {
        throw new AppError('PET_LAUNCH_CONFLICT', { petId, reason: 'pet_not_active' })
      }
      const updated = this.deps.pets.get(petId)
      this.deps.audit.append({
        actor: { kind: 'local-user' },
        action: 'pet.deactivated',
        targetType: 'pet',
        targetId: petId,
        outcome: 'success',
        requestId: ids.requestId,
        traceId: ids.traceId,
        metadata: { rowVersion: updated.rowVersion }
      })
      events.append({
        type: 'pet.deactivated',
        scopeKind: 'pet',
        scopeId: petId,
        payload: { petId, rowVersion: updated.rowVersion },
        requestId: ids.requestId,
        traceId: ids.traceId
      })
      return updated
    })
  }

  fail(launchId: string, errorCode: string, ids: RequestIds): PetLaunchDto {
    const row = this.requireRow(launchId)
    if (row.status === 'failed') return toLaunchDto(row)
    if (row.status !== 'pending') {
      throw new AppError(row.status === 'expired' ? 'PET_LAUNCH_EXPIRED' : 'PET_LAUNCH_CONFLICT', {
        launchId
      })
    }
    this.expireIfNeeded(row)
    return withEvents(this.deps.db, this.deps.events, (events) => {
      const now = this.deps.clock.now()
      const failed = this.deps.db
        .prepare(
          `update pet_launches
           set status = 'failed', error_code = ?, updated_at = ?, row_version = row_version + 1
           where id = ? and status = 'pending' and row_version = ?`
        )
        .run(errorCode, now, launchId, row.row_version)
      if (failed.changes !== 1) {
        throw new AppError('PET_LAUNCH_CONFLICT', { launchId })
      }
      this.deps.audit.append({
        actor: { kind: 'local-user' },
        action: 'pet.launch.failed',
        targetType: 'pet',
        targetId: row.pet_id,
        outcome: 'failed',
        requestId: ids.requestId,
        traceId: ids.traceId,
        metadata: { launchId, errorCode }
      })
      events.append({
        type: 'pet.launch.failed',
        scopeKind: 'pet',
        scopeId: row.pet_id,
        payload: { petId: row.pet_id, launchId, errorCode },
        requestId: ids.requestId,
        traceId: ids.traceId
      })
      return toLaunchDto(this.requireRow(launchId))
    })
  }

  private requireBinding(petId: string): LaunchBindingRow {
    const row = this.deps.db
      .prepare(
        `select b.id as binding_id, p.active_model_id as artifact_id,
                a.content_digest as artifact_hash
         from runtime_bindings b
         join pets p
           on p.id = b.pet_id and p.model_type = b.model_type and p.model_id = b.model_id
         join model_artifacts a on a.id = p.active_model_id
         where b.pet_id = ? and p.deleted_at is null
         order by b.updated_at desc, b.id desc
         limit 1`
      )
      .get(petId) as LaunchBindingRow | undefined
    if (!row) throw new AppError('PET_MODEL_NOT_READY', { reason: 'runtime binding is missing' })
    return row
  }

  private requireCommitBinding(row: LaunchRow, proof: PetLaunchProof, launchId: string): LaunchBindingRow {
    if (!proof.idleReady) {
      throw new AppError('PET_LAUNCH_CONFLICT', { launchId, reason: 'idle_not_ready' })
    }
    if (proof.artifactHash !== row.artifact_hash) {
      throw new AppError('PET_LAUNCH_CONFLICT', { launchId, reason: 'artifact_hash_changed' })
    }
    const binding = this.deps.db
      .prepare(
        `select b.id as binding_id, p.active_model_id as artifact_id,
                a.content_digest as artifact_hash
         from runtime_bindings b
         join pets p
           on p.id = b.pet_id and p.model_type = b.model_type and p.model_id = b.model_id
         join model_artifacts a on a.id = p.active_model_id
         where b.id = ? and b.pet_id = ?`
      )
      .get(row.binding_id, row.pet_id) as LaunchBindingRow | undefined
    if (
      !binding ||
      binding.artifact_hash !== proof.artifactHash ||
      (row.to_artifact_id !== null && binding.artifact_id !== row.to_artifact_id)
    ) {
      throw new AppError('PET_LAUNCH_CONFLICT', { launchId, reason: 'binding_changed' })
    }
    return binding
  }

  private replaceActivePet(row: LaunchRow, launchId: string, now: number): void {
    const current = this.activePet()
    if (row.expected_enabled_pet_id === null) {
      if (current !== null) {
        throw new AppError('PET_LAUNCH_CONFLICT', { launchId, reason: 'active_pet_changed' })
      }
    } else {
      if (
        current?.id !== row.expected_enabled_pet_id ||
        current.row_version !== row.expected_enabled_row_version
      ) {
        throw new AppError('PET_LAUNCH_CONFLICT', { launchId, reason: 'active_pet_changed' })
      }
      const disabled = this.deps.db
        .prepare(
          `update pets
           set enabled = 0, updated_at = ?, row_version = row_version + 1
           where id = ? and row_version = ? and enabled = 1 and deleted_at is null`
        )
        .run(now, row.expected_enabled_pet_id, row.expected_enabled_row_version)
      if (disabled.changes !== 1) {
        throw new AppError('PET_LAUNCH_CONFLICT', { launchId, reason: 'active_pet_changed' })
      }
    }
    const enabled = this.deps.db
      .prepare(
        `update pets
         set enabled = 1, last_started_at = ?, updated_at = ?, row_version = row_version + 1
         where id = ? and deleted_at is null`
      )
      .run(now, now, row.pet_id)
    if (enabled.changes !== 1) {
      throw new AppError('PET_LAUNCH_CONFLICT', { launchId, reason: 'pet_unavailable' })
    }
  }

  private markCommitted(row: LaunchRow, launchId: string, now: number, result: PetDto): void {
    const committed = this.deps.db
      .prepare(
        `update pet_launches
         set status = 'committed', committed_at = ?, result_json = ?, updated_at = ?,
           row_version = row_version + 1
         where id = ? and status = 'pending' and row_version = ?`
      )
      .run(now, JSON.stringify(result), now, launchId, row.row_version)
    if (committed.changes !== 1) {
      throw new AppError('PET_LAUNCH_CONFLICT', { launchId })
    }
  }

  private committedResult(row: LaunchRow): PetDto {
    if (row.result_json === null) return this.deps.pets.get(row.pet_id)
    return petDtoSchema.parse(JSON.parse(row.result_json))
  }

  private appendLaunched(
    row: LaunchRow,
    binding: LaunchBindingRow,
    launchId: string,
    now: number,
    ids: RequestIds,
    events: EventBuffer
  ): void {
    this.deps.audit.append({
      actor: { kind: 'local-user' },
      action: 'pet.launched',
      targetType: 'pet',
      targetId: row.pet_id,
      outcome: 'success',
      requestId: ids.requestId,
      traceId: ids.traceId,
      metadata: {
        launchId,
        artifactId: binding.artifact_id,
        previousPetId: row.expected_enabled_pet_id
      }
    })
    events.append({
      type: 'pet.launched',
      scopeKind: 'pet',
      scopeId: row.pet_id,
      payload: {
        petId: row.pet_id,
        launchId,
        artifactId: binding.artifact_id,
        previousPetId: row.expected_enabled_pet_id,
        startedAt: now
      },
      requestId: ids.requestId,
      traceId: ids.traceId
    })
  }

  private activePet(): ActivePetRow | null {
    return (
      (this.deps.db
        .prepare(
          `select id, row_version from pets
           where enabled = 1 and deleted_at is null
           order by last_started_at desc, id asc limit 1`
        )
        .get() as ActivePetRow | undefined) ?? null
    )
  }

  private requireRow(launchId: string): LaunchRow {
    if (!isId('petLaunch', launchId)) {
      throw new AppError('RESOURCE_NOT_FOUND', { resource: 'petLaunch' })
    }
    const row = this.deps.db
      .prepare(
        `select l.*, coalesce(l.to_artifact_id, p.active_model_id) as artifact_id
         from pet_launches l
         join pets p on p.id = l.pet_id
         where l.id = ?`
      )
      .get(launchId) as LaunchRow | undefined
    if (!row) throw new AppError('RESOURCE_NOT_FOUND', { resource: 'petLaunch' })
    return row
  }

  private expirePending(petId: string, now: number): void {
    this.deps.db
      .prepare(
        `update pet_launches
         set status = 'expired', updated_at = ?, row_version = row_version + 1
         where pet_id = ? and status = 'pending' and expires_at <= ?`
      )
      .run(now, petId, now)
  }

  private expireIfNeeded(row: LaunchRow): void {
    const now = this.deps.clock.now()
    if (row.status !== 'pending' || now < row.expires_at) return
    this.deps.db
      .prepare(
        `update pet_launches
         set status = 'expired', updated_at = ?, row_version = row_version + 1
         where id = ? and status = 'pending' and row_version = ?`
      )
      .run(now, row.id, row.row_version)
    throw new AppError('PET_LAUNCH_EXPIRED', { launchId: row.id })
  }
}
