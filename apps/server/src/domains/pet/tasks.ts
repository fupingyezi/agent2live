import type Database from 'better-sqlite3'
import {
  externalTaskDtoSchema,
  isId,
  newId,
  petMonitorSettingsSchema,
  type ExternalTaskDto,
  type ExternalTaskListResult,
  type IngestExternalTaskResult,
  type NormalizedExternalTaskEvent,
  type PatchPetMonitorSettingsInput,
  type PetMonitorSettings
} from '@agent2live/contracts'
import { AppError } from '../../platform/errors'
import type { EventStore } from '../../platform/events/store'
import type { AuditService } from '../../platform/services/audit'
import type { Clock } from '../../platform/services/clock'
import { withEvents } from '../../platform/services/events-buffer'
import type { RequestIds } from '../../platform/services/request-ids'
import type { PetService } from './pets'

interface TaskRow {
  id: string
  source: NormalizedExternalTaskEvent['source']
  external_run_id: string
  event_id: string
  project_label: string
  activity_label: string | null
  status: NormalizedExternalTaskEvent['status']
  started_at: number
  updated_at: number
  duration_ms: number
  completed_at: number | null
  row_version: number
}

interface SourceRow {
  source: NormalizedExternalTaskEvent['source']
  available: number
  reason_code: string | null
  last_sync_at: number | null
}

interface SettingsRow {
  pet_id: string
  status_bar_enabled: number
  complete_alert_enabled: number
  row_version: number
  updated_at: number
}

export interface ExternalTaskServiceDeps {
  db: Database.Database
  clock: Clock
  events: EventStore
  audit: AuditService
  pets: PetService
}

function toDto(row: TaskRow): ExternalTaskDto {
  return externalTaskDtoSchema.parse({
    id: row.id,
    source: row.source,
    externalRunId: row.external_run_id,
    eventId: row.event_id,
    projectLabel: row.project_label,
    activityLabel: row.activity_label,
    status: row.status,
    startedAt: row.started_at,
    updatedAt: row.updated_at,
    durationMs: row.duration_ms,
    completedAt: row.completed_at,
    rowVersion: row.row_version
  })
}

function toSettings(row: SettingsRow): PetMonitorSettings {
  return petMonitorSettingsSchema.parse({
    petId: row.pet_id,
    statusBarEnabled: row.status_bar_enabled === 1,
    completeAlertEnabled: row.complete_alert_enabled === 1,
    rowVersion: row.row_version,
    updatedAt: row.updated_at
  })
}

/** 外部任务只来自归一化事件；来源健康为 false 时列表不展示旧任务。 */
export class ExternalTaskService {
  constructor(private readonly deps: ExternalTaskServiceDeps) {}

  ingest(event: NormalizedExternalTaskEvent, ids: RequestIds): IngestExternalTaskResult {
    const now = this.deps.clock.now()
    return withEvents(this.deps.db, this.deps.events, (events) => {
      const recorded = this.deps.db
        .prepare(
          'insert or ignore into external_task_events (source, event_id, external_run_id, received_at) values (?, ?, ?, ?)'
        )
        .run(event.source, event.eventId, event.externalRunId, now)
      if (recorded.changes === 0) {
        return { accepted: false, deduplicated: true, completedTransition: false }
      }
      const previous = this.deps.db
        .prepare('select * from external_tasks where source = ? and external_run_id = ?')
        .get(event.source, event.externalRunId) as TaskRow | undefined
      const completedAt = event.status === 'completed' ? event.updatedAt : (previous?.completed_at ?? null)
      if (previous === undefined) {
        this.deps.db
          .prepare(
            `insert into external_tasks
             (id, source, external_run_id, event_id, project_label, activity_label, status,
              started_at, updated_at, duration_ms, first_seen_at, last_event_at, completed_at, row_version)
             values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`
          )
          .run(
            newId('externalTask'),
            event.source,
            event.externalRunId,
            event.eventId,
            event.projectLabel,
            event.activityLabel,
            event.status,
            event.startedAt,
            event.updatedAt,
            event.durationMs,
            now,
            now,
            completedAt
          )
      } else {
        this.deps.db
          .prepare(
            `update external_tasks
             set event_id = ?, project_label = ?, activity_label = ?, status = ?,
                 started_at = ?, updated_at = ?, duration_ms = ?, last_event_at = ?,
                 completed_at = ?, row_version = row_version + 1
             where id = ?`
          )
          .run(
            event.eventId,
            event.projectLabel,
            event.activityLabel,
            event.status,
            event.startedAt,
            event.updatedAt,
            event.durationMs,
            now,
            completedAt,
            previous.id
          )
      }
      this.deps.db
        .prepare(
          `insert into external_task_sources
           (source, last_event_cursor, last_sync_at, available, reason_code, row_version)
           values (?, ?, ?, 1, null, 1)
           on conflict(source) do update set
             last_event_cursor = excluded.last_event_cursor,
             last_sync_at = excluded.last_sync_at,
             available = 1,
             reason_code = null,
             row_version = external_task_sources.row_version + 1`
        )
        .run(event.source, event.eventId, now)

      const completedTransition =
        previous !== undefined &&
        (previous.status === 'working' || previous.status === 'waiting') &&
        event.status === 'completed'
      const scopeId = this.activePetId()
      events.append({
        type: 'pet.task.updated',
        scopeKind: 'pet',
        scopeId,
        payload: {
          source: event.source,
          externalRunId: event.externalRunId,
          projectLabel: event.projectLabel,
          status: event.status
        },
        requestId: ids.requestId,
        traceId: ids.traceId
      })
      if (completedTransition) {
        events.append({
          type: 'pet.task.completed',
          scopeKind: 'pet',
          scopeId,
          payload: {
            source: event.source,
            externalRunId: event.externalRunId,
            projectLabel: event.projectLabel
          },
          requestId: ids.requestId,
          traceId: ids.traceId
        })
      }
      return { accepted: true, deduplicated: false, completedTransition }
    })
  }

  list(petId: string): ExternalTaskListResult {
    this.deps.pets.get(petId)
    const sources = this.deps.db
      .prepare(
        'select source, available, reason_code, last_sync_at from external_task_sources order by source'
      )
      .all() as SourceRow[]
    const health = sources.map((row) => ({
      source: row.source,
      available: row.available === 1,
      reasonCode: row.reason_code,
      lastSyncAt: row.last_sync_at
    }))
    const availableSources = health.filter((item) => item.available).map((item) => item.source)
    if (availableSources.length === 0) return { available: false, items: [], sources: health }
    const placeholders = availableSources.map(() => '?').join(', ')
    const rows = this.deps.db
      .prepare(
        `select * from external_tasks
         where status in ('working', 'waiting') and source in (${placeholders})
         order by updated_at desc, id desc`
      )
      .all(...availableSources) as TaskRow[]
    return {
      available: true,
      items: rows.map(toDto),
      sources: health
    }
  }

  markSourceUnavailable(source: NormalizedExternalTaskEvent['source'], reasonCode: string): void {
    const now = this.deps.clock.now()
    this.deps.db
      .prepare(
        `insert into external_task_sources
         (source, last_event_cursor, last_sync_at, available, reason_code, row_version)
         values (?, null, ?, 0, ?, 1)
         on conflict(source) do update set
           last_sync_at = excluded.last_sync_at,
           available = 0,
           reason_code = excluded.reason_code,
           row_version = external_task_sources.row_version + 1`
      )
      .run(source, now, reasonCode.slice(0, 128))
  }

  monitorSettings(petId: string): PetMonitorSettings {
    this.ensurePet(petId)
    return toSettings(this.settingsRow(petId))
  }

  patchMonitorSettings(
    petId: string,
    input: PatchPetMonitorSettingsInput,
    ifMatch: number,
    ids: RequestIds
  ): PetMonitorSettings {
    this.ensurePet(petId)
    const current = toSettings(this.settingsRow(petId))
    if (current.rowVersion !== ifMatch) {
      throw new AppError('ROW_VERSION_CONFLICT', { expected: ifMatch, actual: current.rowVersion })
    }
    const now = this.deps.clock.now()
    return withEvents(this.deps.db, this.deps.events, (events) => {
      this.deps.db
        .prepare(
          `update pet_monitor_settings
           set status_bar_enabled = ?, complete_alert_enabled = ?, updated_at = ?,
               row_version = row_version + 1
           where pet_id = ? and row_version = ?`
        )
        .run(
          input.statusBarEnabled === undefined
            ? current.statusBarEnabled
              ? 1
              : 0
            : input.statusBarEnabled
              ? 1
              : 0,
          input.completeAlertEnabled === undefined
            ? current.completeAlertEnabled
              ? 1
              : 0
            : input.completeAlertEnabled
              ? 1
              : 0,
          now,
          petId,
          ifMatch
        )
      events.append({
        type: 'pet.task.monitor_settings.updated',
        scopeKind: 'pet',
        scopeId: petId,
        payload: {
          statusBarEnabled: input.statusBarEnabled ?? current.statusBarEnabled,
          completeAlertEnabled: input.completeAlertEnabled ?? current.completeAlertEnabled
        },
        requestId: ids.requestId,
        traceId: ids.traceId
      })
      this.deps.audit.append({
        actor: { kind: 'local-user' },
        action: 'pet.task.monitor_settings.updated',
        targetType: 'pet',
        targetId: petId,
        outcome: 'success',
        requestId: ids.requestId,
        traceId: ids.traceId,
        metadata: {
          statusBarEnabled: input.statusBarEnabled ?? current.statusBarEnabled,
          completeAlertEnabled: input.completeAlertEnabled ?? current.completeAlertEnabled
        }
      })
      return toSettings(this.settingsRow(petId))
    })
  }

  private settingsRow(petId: string): SettingsRow {
    const existing = this.deps.db
      .prepare('select * from pet_monitor_settings where pet_id = ?')
      .get(petId) as SettingsRow | undefined
    if (existing) return existing
    this.deps.db
      .prepare(
        `insert into pet_monitor_settings
         (pet_id, status_bar_enabled, complete_alert_enabled, updated_at, row_version)
         values (?, 0, 0, ?, 1)`
      )
      .run(petId, this.deps.clock.now())
    return this.deps.db
      .prepare('select * from pet_monitor_settings where pet_id = ?')
      .get(petId) as SettingsRow
  }

  private ensurePet(petId: string): void {
    if (!isId('pet', petId)) throw new AppError('RESOURCE_NOT_FOUND', { resource: 'pet' })
    this.deps.pets.get(petId)
  }

  private activePetId(): string {
    const row = this.deps.db
      .prepare('select id from pets where enabled = 1 and deleted_at is null limit 1')
      .get() as { id: string } | undefined
    return row?.id ?? 'system'
  }
}
