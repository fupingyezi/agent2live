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
  type PetRuntimeDto
} from '@agent2live/contracts'
import { AppError } from '../../platform/errors'
import type { EventStore } from '../../platform/events/store'
import type { AuditService } from '../../platform/services/audit'
import type { Clock } from '../../platform/services/clock'
import { withEvents, type EventBuffer } from '../../platform/services/events-buffer'
import type { RequestIds } from '../../platform/services/request-ids'
import type { ModelPreviewService } from '../live2d'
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
    const pet = this.deps.pets.get(petId)
    const binding = this.requireBinding(pet)
    const now = this.deps.clock.now()
    this.expirePending(petId, now)
    const existing = this.deps.db
      .prepare(
        `select id, expires_at from pet_launches
         where pet_id = ? and status = 'pending'
         order by created_at desc, id desc limit 1`
      )
      .get(petId) as { id: string; expires_at: number } | undefined
    if (existing) {
      return { launchId: existing.id, expiresAt: existing.expires_at }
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
            expected_enabled_pet_id, expected_enabled_row_version)
           values (?, ?, ?, ?, 'pending', ?, null, ?, null, ?, 1, ?, ?)`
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
          active?.row_version ?? null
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
        `select l.*, b.model_artifact_id as artifact_id, b.persona_version_id,
                pv.persona_json, p.window_config_json, b.motion_map_json
         from pet_launches l
         join pets p on p.id = l.pet_id and p.deleted_at is null
         join runtime_bindings b on b.id = l.binding_id
           and b.pet_id = l.pet_id and b.model_artifact_id = p.active_model_id
         join persona_versions pv on pv.id = b.persona_version_id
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
        `select p.id as pet_id, b.id as binding_id, b.model_artifact_id as artifact_id,
                a.content_digest as artifact_hash, b.persona_version_id, pv.persona_json,
                p.window_config_json, b.motion_map_json
         from pets p
         join runtime_bindings b
           on b.pet_id = p.id and b.model_artifact_id = p.active_model_id
         join model_artifacts a on a.id = b.model_artifact_id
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
        `select p.id as pet_id, b.id as binding_id, b.model_artifact_id as artifact_id,
                a.content_digest as artifact_hash, b.persona_version_id, pv.persona_json,
                p.window_config_json, b.motion_map_json
         from pets p
         join runtime_bindings b
           on b.pet_id = p.id and b.model_artifact_id = p.active_model_id
         join model_artifacts a on a.id = b.model_artifact_id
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
      modelError: null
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

  private requireBinding(pet: PetDto): LaunchBindingRow {
    const row = this.deps.db
      .prepare(
        `select b.id as binding_id, b.model_artifact_id as artifact_id,
                a.content_digest as artifact_hash
         from runtime_bindings b
         join pets p on p.id = b.pet_id and p.active_model_id = b.model_artifact_id
         join model_artifacts a on a.id = b.model_artifact_id
         where b.pet_id = ?`
      )
      .get(pet.id) as LaunchBindingRow | undefined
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
        `select b.id as binding_id, b.model_artifact_id as artifact_id,
                a.content_digest as artifact_hash
         from runtime_bindings b
         join pets p on p.id = b.pet_id and p.active_model_id = b.model_artifact_id
         join model_artifacts a on a.id = b.model_artifact_id
         where b.id = ? and b.pet_id = ?`
      )
      .get(row.binding_id, row.pet_id) as LaunchBindingRow | undefined
    if (!binding || binding.artifact_hash !== proof.artifactHash) {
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
        `select l.*, b.model_artifact_id as artifact_id
         from pet_launches l
         join runtime_bindings b on b.id = l.binding_id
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
