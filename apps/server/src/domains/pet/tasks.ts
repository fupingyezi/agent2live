import type Database from 'better-sqlite3'
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { chmodSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  HOOK_RUNTIME_DESCRIPTOR_FILENAME,
  externalTaskDtoSchema,
  externalTaskSourceDtoSchema,
  externalTaskSourceHealthSchema,
  hookRuntimeDescriptorFileSchema,
  isId,
  newId,
  normalizedExternalTaskEventSchema,
  petMonitorSettingsSchema,
  type ExternalTaskDto,
  type ExternalTaskListResult,
  type ExternalTaskSourceDto,
  type ExternalTaskSourceHealth,
  type ExternalTaskSourceListResult,
  type ExternalTaskSourceStatus,
  type HookActivityKind,
  type HookRuntimeDescriptorFile,
  type HookSignal,
  type IngestExternalTaskResult,
  type NormalizedExternalTaskEvent,
  type PatchExternalTaskSourceInput,
  type PatchPetMonitorSettingsInput,
  type PetMonitorSettings
} from '@agent2live/contracts'
import { AppError } from '../../platform/errors'
import { withEvents, type EventBuffer } from '../../platform/services/events-buffer'
import type { EventStore } from '../../platform/events/store'
import type { AuditService } from '../../platform/services/audit'
import type { Clock } from '../../platform/services/clock'
import type { RequestIds } from '../../platform/services/request-ids'
import type { PetService } from './pets'

type ExternalTaskSource = NormalizedExternalTaskEvent['source']

interface TaskRow {
  id: string
  source: ExternalTaskSource
  installation_id: string
  external_run_id: string
  session_key: string
  turn_key: string | null
  turn_reliable: number
  event_id: string
  project_label: string
  activity_label: string | null
  status: NormalizedExternalTaskEvent['status']
  started_at: number
  updated_at: number
  duration_ms: number
  first_seen_at: number
  last_event_at: number
  last_observed_at: number
  completed_at: number | null
  closed_at: number | null
  boot_id: string
  row_version: number
}

interface SourceRow {
  source: ExternalTaskSource
  enabled: number
  installation_id: string | null
  config_state: 'unsupported' | 'not_installed' | 'pending_trust' | 'installed' | 'error'
  reason_code: string | null
  ever_seen: number
  last_sync_at: number | null
  config_synced_at: number | null
  updated_at: number
  row_version: number
}

interface SettingsRow {
  pet_id: string
  status_bar_enabled: number
  complete_alert_enabled: number
  row_version: number
  updated_at: number
}

interface CredentialEntry {
  installationId: string
  token: string
  tokenHash: Buffer
}

export interface ExternalTaskServiceDeps {
  db: Database.Database
  dataDir: string
  clock: Clock
  events: EventStore
  audit: AuditService
  pets: PetService
  bootId?: string
  notifyHookSourceChanged?: ((source: ExternalTaskSource) => void) | undefined
}

const ACTIVITY_TIMEOUT_MS = 5 * 60 * 1000
const SIGNAL_STALE_MS = 5 * 60 * 1000
const SIGNAL_FUTURE_TOLERANCE_MS = 60 * 1000
const RETENTION_MS = 7 * 24 * 60 * 60 * 1000
const CLEANUP_INTERVAL_MS = 10 * 60 * 1000
const CLEANUP_BATCH_LIMIT = 500
const CLEANUP_MAX_BATCHES = 10
const ACTIVE_STATUSES = new Set(['working', 'waiting'])

const ACTIVITY_LABELS: Record<HookActivityKind, string> = {
  read: '读取文件',
  edit: '编辑文件',
  run: '运行命令',
  search: '搜索',
  other: '使用工具'
}

function sha256(value: string): Buffer {
  return createHash('sha256').update(value).digest()
}

function fitIdentifier(value: string): string {
  return value.length <= 128 ? value : `h:${sha256(value).toString('hex')}`
}

function deriveRunId(
  source: ExternalTaskSource,
  installationId: string,
  sessionKey: string,
  turnKey: string
): string {
  const digest = sha256([source, installationId, sessionKey, turnKey].join('\u0000')).toString('hex')
  return `run_${digest.slice(0, 32)}`
}

function runIdForDelivery(
  source: ExternalTaskSource,
  installationId: string,
  sessionKey: string,
  deliveryId: string
): string {
  const digest = sha256([source, installationId, sessionKey, deliveryId].join('\u0000')).toString('hex')
  return `run_${digest.slice(0, 32)}`
}

function activityLabelOf(activity: HookActivityKind | null): string | null {
  return activity === null ? null : ACTIVITY_LABELS[activity]
}

function isActiveStatus(status: NormalizedExternalTaskEvent['status']): boolean {
  return ACTIVE_STATUSES.has(status)
}

function isClosedRow(row: TaskRow): boolean {
  return (
    row.closed_at !== null ||
    row.status === 'completed' ||
    row.status === 'failed' ||
    row.status === 'cancelled' ||
    row.status === 'unknown'
  )
}

function toDto(row: TaskRow, now: number): ExternalTaskDto {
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
    expiresInMs: isActiveStatus(row.status)
      ? Math.max(0, row.last_event_at + ACTIVITY_TIMEOUT_MS - now)
      : null,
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

/**
 * 外部任务投影只接受受控 Hook 信号。
 * 轮次状态机、去重、过期和来源可用性都在同一写事务内完成，提交后再广播领域事件。
 */
export class ExternalTaskService {
  private readonly bootId: string
  private readonly credentials = new Map<ExternalTaskSource, CredentialEntry>()
  private readonly calibrated = new Set<ExternalTaskSource>()
  private baseUrl: string | null = null
  private lastCleanupAt = 0

  constructor(private readonly deps: ExternalTaskServiceDeps) {
    this.bootId = deps.bootId ?? randomUUID()
  }

  setBaseUrl(baseUrl: string): void {
    this.baseUrl = baseUrl
    this.writeDescriptor()
  }

  verifyReporterToken(token: string): { source: ExternalTaskSource; installationId: string } | null {
    if (token.length === 0) return null
    const hash = sha256(token)
    for (const [source, entry] of this.credentials) {
      if (entry.tokenHash.length === hash.length && timingSafeEqual(entry.tokenHash, hash)) {
        return { source, installationId: entry.installationId }
      }
    }
    return null
  }

  dispose(): void {
    this.credentials.clear()
    rmSync(this.descriptorPath(), { force: true })
  }

  ingestSignal(
    signal: HookSignal,
    binding: { source: ExternalTaskSource; installationId: string } | null,
    ids: RequestIds
  ): IngestExternalTaskResult {
    if (
      binding !== null &&
      (binding.source !== signal.source || binding.installationId !== signal.installationId)
    ) {
      throw new AppError('AUTH_LOCAL_TOKEN_INVALID')
    }
    this.requireReadySource(signal)
    const beforeStatus = this.sourceStatus(this.sourceRow(signal.source))
    const now = this.deps.clock.now()
    const result = withEvents(this.deps.db, this.deps.events, (events) =>
      this.applySignal(signal, now, ids, events)
    )
    const afterStatus = this.sourceStatus(this.sourceRow(signal.source))
    if (afterStatus !== beforeStatus) this.deps.notifyHookSourceChanged?.(signal.source)
    this.maybeCleanup(now)
    return result
  }

  patchSource(
    source: ExternalTaskSource,
    input: PatchExternalTaskSourceInput,
    ifMatch: number,
    ids: RequestIds
  ): ExternalTaskSourceDto {
    const now = this.deps.clock.now()
    const beforeStatus = this.sourceStatus(this.sourceRow(source))
    const dto = withEvents(this.deps.db, this.deps.events, (events) => {
      const current = this.sourceRow(source)
      if (current.row_version !== ifMatch) {
        throw new AppError('ROW_VERSION_CONFLICT', { expected: ifMatch, actual: current.row_version })
      }
      const installationChanged = current.installation_id !== input.installationId
      const everSeen = installationChanged ? 0 : current.ever_seen
      const lastSyncAt = installationChanged ? null : current.last_sync_at
      this.deps.db
        .prepare(
          `update external_task_sources
           set enabled = ?, installation_id = ?, config_state = ?, reason_code = ?, ever_seen = ?,
               last_sync_at = ?, config_synced_at = ?, updated_at = ?, row_version = row_version + 1
           where source = ? and row_version = ?`
        )
        .run(
          input.enabled ? 1 : 0,
          input.installationId,
          input.configState,
          input.reasonCode,
          everSeen,
          lastSyncAt,
          now,
          now,
          source,
          ifMatch
        )
      this.calibrated.add(source)
      const live = input.enabled && input.configState === 'installed' && input.installationId !== null
      if (live) {
        const existing = this.credentials.get(source)
        if (existing === undefined || existing.installationId !== input.installationId) {
          const token = randomBytes(32).toString('base64url')
          this.credentials.set(source, {
            installationId: input.installationId!,
            token,
            tokenHash: sha256(token)
          })
        }
      } else {
        this.credentials.delete(source)
      }
      if (installationChanged) {
        this.revokeActiveTasks(source, live ? input.installationId : null, now, ids, events)
      } else if (!live) {
        this.revokeActiveTasks(source, null, now, ids, events)
      }
      this.writeDescriptor()
      const next = this.sourceDto(this.sourceRow(source))
      this.emitSourceUpdated(events, next, ids)
      return next
    })
    if (this.sourceStatus(this.sourceRow(source)) !== beforeStatus) {
      this.deps.notifyHookSourceChanged?.(source)
    }
    return dto
  }

  listSources(): ExternalTaskSourceListResult {
    const rows = this.deps.db
      .prepare('select * from external_task_sources order by source')
      .all() as SourceRow[]
    return { items: rows.map((row) => this.sourceDto(row)) }
  }

  list(petId: string): ExternalTaskListResult {
    this.deps.pets.get(petId)
    const now = this.deps.clock.now()
    const sourceRows = this.deps.db
      .prepare('select * from external_task_sources order by source')
      .all() as SourceRow[]
    const sources: ExternalTaskSourceHealth[] = sourceRows.map((row) => this.healthOf(row))
    const activeSources = sourceRows.filter((row) => this.sourceStatus(row) === 'active')
    if (activeSources.length === 0) return { available: false, items: [], sources }
    const cutoff = now - ACTIVITY_TIMEOUT_MS
    const items: ExternalTaskDto[] = []
    const select = this.deps.db.prepare(
      `select * from external_tasks
       where source = ? and installation_id = ? and status in ('working', 'waiting') and last_event_at > ?
       order by updated_at desc, id desc`
    )
    for (const source of activeSources) {
      const rows = select.all(source.source, source.installation_id, cutoff) as TaskRow[]
      for (const row of rows) items.push(toDto(row, now))
    }
    items.sort((left, right) => right.updatedAt - left.updatedAt || right.id.localeCompare(left.id))
    this.maybeCleanup(now)
    return { available: true, items, sources }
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

  private applySignal(
    signal: HookSignal,
    now: number,
    ids: RequestIds,
    events: EventBuffer
  ): IngestExternalTaskResult {
    const eventId = this.eventIdFor(signal)
    if (this.isDuplicate(signal, eventId)) {
      return { accepted: false, deduplicated: true, completedTransition: false }
    }
    if (signal.observedAt > now + SIGNAL_FUTURE_TOLERANCE_MS || signal.observedAt < now - SIGNAL_STALE_MS) {
      return { accepted: false, deduplicated: false, completedTransition: false }
    }
    if (signal.kind === 'sessionEnd') {
      this.recordEvent(signal, eventId, null, now)
      this.closeSession(signal, now, ids, events)
      this.markSourceSignal(signal.source, now, ids, events)
      return { accepted: true, deduplicated: false, completedTransition: false }
    }
    if (signal.kind === 'submit') {
      return this.applySubmit(signal, eventId, now, ids, events)
    }
    return this.applyFollowup(signal, eventId, now, ids, events)
  }

  private applySubmit(
    signal: HookSignal,
    eventId: string,
    now: number,
    ids: RequestIds,
    events: EventBuffer
  ): IngestExternalTaskResult {
    const turnKey = signal.turnKey
    let runId: string
    let row: TaskRow | undefined
    if (turnKey !== undefined) {
      runId = deriveRunId(signal.source, signal.installationId, signal.sessionKey, turnKey)
      row = this.findTaskByRun(signal.source, runId)
    } else {
      const active = this.findSessionTask(signal)
      if (active !== undefined && !this.isExpired(active, now)) {
        runId = active.external_run_id
        row = active
      } else {
        if (active !== undefined) this.closeTaskUnknown(active, now, ids, events)
        const closed = this.findLatestClosedSessionTask(signal)
        if (closed !== undefined && signal.observedAt <= closed.last_observed_at) {
          this.recordEvent(signal, eventId, null, now)
          return { accepted: false, deduplicated: false, completedTransition: false }
        }
        runId = runIdForDelivery(signal.source, signal.installationId, signal.sessionKey, signal.deliveryId)
      }
    }
    if (row !== undefined && isClosedRow(row)) {
      this.recordEvent(signal, eventId, runId, now)
      return { accepted: false, deduplicated: true, completedTransition: false }
    }
    this.closeOtherSessionTasks(signal, runId, now, ids, events)
    if (row === undefined) {
      const created = this.newTaskRow(signal, runId, eventId, turnKey !== undefined, now)
      this.insertTask(created, eventId)
      this.recordEvent(signal, eventId, runId, now)
      this.appendTaskUpdated(events, created, ids)
      this.markSourceSignal(signal.source, now, ids, events)
      return { accepted: true, deduplicated: false, completedTransition: false }
    }
    const next: TaskRow = {
      ...row,
      event_id: eventId,
      project_label: signal.projectLabel,
      activity_label: null,
      status: 'working',
      updated_at: now,
      duration_ms: this.durationAt(row, now),
      last_event_at: now,
      last_observed_at: Math.max(row.last_observed_at, signal.observedAt),
      boot_id: this.bootId,
      row_version: row.row_version + 1
    }
    this.updateTask(next, eventId)
    this.recordEvent(signal, eventId, runId, now)
    this.appendTaskUpdated(events, next, ids)
    this.markSourceSignal(signal.source, now, ids, events)
    return { accepted: true, deduplicated: false, completedTransition: false }
  }

  private applyFollowup(
    signal: HookSignal,
    eventId: string,
    now: number,
    ids: RequestIds,
    events: EventBuffer
  ): IngestExternalTaskResult {
    const target = this.resolveFollowup(signal)
    if (target === null) {
      const runId =
        signal.turnKey === undefined
          ? null
          : deriveRunId(signal.source, signal.installationId, signal.sessionKey, signal.turnKey)
      this.recordEvent(signal, eventId, runId, now)
      return { accepted: false, deduplicated: false, completedTransition: false }
    }
    const { row, runId } = target
    if (isClosedRow(row)) {
      this.recordEvent(signal, eventId, runId, now)
      return { accepted: false, deduplicated: false, completedTransition: false }
    }
    const expired = this.isExpired(row, now)
    switch (signal.kind) {
      case 'toolStart':
        return this.applyToolEvent(signal, row, eventId, runId, now, ids, events, 'start')
      case 'toolEnd':
        return this.applyToolEvent(signal, row, eventId, runId, now, ids, events, 'end')
      case 'wait':
        return this.applyWait(signal, row, eventId, runId, now, ids, events, expired)
      case 'stop':
        return this.applyStop(signal, row, eventId, runId, now, ids, events, expired)
      case 'interrupt':
      case 'failure':
        return this.applyTerminal(signal, row, eventId, runId, now, ids, events)
      default:
        this.recordEvent(signal, eventId, runId, now)
        return { accepted: false, deduplicated: false, completedTransition: false }
    }
  }

  private resolveFollowup(signal: HookSignal): { row: TaskRow; runId: string } | null {
    if (signal.turnKey !== undefined) {
      const runId = deriveRunId(signal.source, signal.installationId, signal.sessionKey, signal.turnKey)
      const row = this.findTaskByRun(signal.source, runId)
      return row === undefined ? null : { row, runId }
    }
    const active = this.findSessionTask(signal)
    return active === undefined ? null : { row: active, runId: active.external_run_id }
  }

  private nextActiveTask(
    signal: HookSignal,
    row: TaskRow,
    eventId: string,
    now: number,
    changes: Partial<TaskRow>
  ): TaskRow {
    return {
      ...row,
      event_id: eventId,
      project_label: signal.projectLabel,
      updated_at: now,
      duration_ms: this.durationAt(row, now),
      last_event_at: now,
      last_observed_at: Math.max(row.last_observed_at, signal.observedAt),
      boot_id: this.bootId,
      row_version: row.row_version + 1,
      ...changes
    }
  }

  private applyToolEvent(
    signal: HookSignal,
    row: TaskRow,
    eventId: string,
    runId: string,
    now: number,
    ids: RequestIds,
    events: EventBuffer,
    phase: 'start' | 'end'
  ): IngestExternalTaskResult {
    if (phase === 'start' && signal.toolUseKey !== undefined && this.hasToolEnd(row, signal.toolUseKey)) {
      this.recordEvent(signal, eventId, runId, now)
      return { accepted: false, deduplicated: false, completedTransition: false }
    }
    const activity =
      phase === 'end'
        ? (activityLabelOf(signal.activity) ?? row.activity_label)
        : activityLabelOf(signal.activity)
    const next = this.nextActiveTask(signal, row, eventId, now, {
      activity_label: activity,
      status: 'working'
    })
    this.updateTask(next, eventId)
    this.recordEvent(signal, eventId, runId, now)
    this.appendTaskUpdated(events, next, ids)
    this.markSourceSignal(signal.source, now, ids, events)
    return { accepted: true, deduplicated: false, completedTransition: false }
  }

  private applyWait(
    signal: HookSignal,
    row: TaskRow,
    eventId: string,
    runId: string,
    now: number,
    ids: RequestIds,
    events: EventBuffer,
    expired: boolean
  ): IngestExternalTaskResult {
    if (expired || row.status === 'waiting') {
      this.recordEvent(signal, eventId, runId, now)
      return { accepted: false, deduplicated: !expired, completedTransition: false }
    }
    const next = this.nextActiveTask(signal, row, eventId, now, {
      activity_label: null,
      status: 'waiting'
    })
    this.updateTask(next, eventId)
    this.recordEvent(signal, eventId, runId, now)
    this.appendTaskUpdated(events, next, ids)
    this.markSourceSignal(signal.source, now, ids, events)
    return { accepted: true, deduplicated: false, completedTransition: false }
  }

  private applyStop(
    signal: HookSignal,
    row: TaskRow,
    eventId: string,
    runId: string,
    now: number,
    ids: RequestIds,
    events: EventBuffer,
    expired: boolean
  ): IngestExternalTaskResult {
    const completedTransition = !expired && row.boot_id === this.bootId && row.turn_reliable === 1
    const next = this.nextActiveTask(signal, row, eventId, now, {
      activity_label: null,
      status: 'completed',
      completed_at: now,
      closed_at: now
    })
    this.updateTask(next, eventId)
    this.recordEvent(signal, eventId, runId, now)
    this.appendTaskUpdated(events, next, ids)
    if (completedTransition) this.appendTaskCompleted(events, next, ids)
    this.markSourceSignal(signal.source, now, ids, events)
    return { accepted: true, deduplicated: false, completedTransition }
  }

  private applyTerminal(
    signal: HookSignal,
    row: TaskRow,
    eventId: string,
    runId: string,
    now: number,
    ids: RequestIds,
    events: EventBuffer
  ): IngestExternalTaskResult {
    const next = this.nextActiveTask(signal, row, eventId, now, {
      activity_label: null,
      status: signal.kind === 'interrupt' ? 'cancelled' : 'failed',
      completed_at: null,
      closed_at: now
    })
    this.updateTask(next, eventId)
    this.recordEvent(signal, eventId, runId, now)
    this.appendTaskUpdated(events, next, ids)
    this.markSourceSignal(signal.source, now, ids, events)
    return { accepted: true, deduplicated: false, completedTransition: false }
  }

  private closeSession(signal: HookSignal, now: number, ids: RequestIds, events: EventBuffer): void {
    const rows = this.deps.db
      .prepare(
        `select * from external_tasks
         where source = ? and installation_id = ? and session_key = ?
           and status in ('working', 'waiting')`
      )
      .all(signal.source, signal.installationId, signal.sessionKey) as TaskRow[]
    for (const row of rows) {
      this.closeTaskUnknown(row, now, ids, events)
    }
  }

  private closeOtherSessionTasks(
    signal: HookSignal,
    exceptRunId: string,
    now: number,
    ids: RequestIds,
    events: EventBuffer
  ): void {
    const rows = this.deps.db
      .prepare(
        `select * from external_tasks
         where source = ? and installation_id = ? and session_key = ?
           and status in ('working', 'waiting') and external_run_id <> ?`
      )
      .all(signal.source, signal.installationId, signal.sessionKey, exceptRunId) as TaskRow[]
    for (const row of rows) this.closeTaskUnknown(row, now, ids, events)
  }

  private closeTaskUnknown(row: TaskRow, now: number, ids: RequestIds, events: EventBuffer): void {
    const next: TaskRow = {
      ...row,
      activity_label: null,
      status: 'unknown',
      updated_at: now,
      duration_ms: this.durationAt(row, now),
      completed_at: null,
      closed_at: now,
      row_version: row.row_version + 1
    }
    this.updateTask(next, next.event_id)
    this.appendTaskUpdated(events, next, ids)
  }

  private revokeActiveTasks(
    source: ExternalTaskSource,
    keepInstallationId: string | null,
    now: number,
    ids: RequestIds,
    events: EventBuffer
  ): void {
    const rows = (
      keepInstallationId === null
        ? this.deps.db
            .prepare(
              `select * from external_tasks
               where source = ? and status in ('working', 'waiting')`
            )
            .all(source)
        : this.deps.db
            .prepare(
              `select * from external_tasks
               where source = ? and status in ('working', 'waiting') and installation_id <> ?`
            )
            .all(source, keepInstallationId)
    ) as TaskRow[]
    for (const row of rows) this.closeTaskUnknown(row, now, ids, events)
  }

  private newTaskRow(
    signal: HookSignal,
    runId: string,
    eventId: string,
    reliable: boolean,
    now: number
  ): TaskRow {
    return {
      id: newId('externalTask'),
      source: signal.source,
      installation_id: signal.installationId,
      external_run_id: runId,
      session_key: signal.sessionKey,
      turn_key: signal.turnKey ?? null,
      turn_reliable: reliable ? 1 : 0,
      event_id: eventId,
      project_label: signal.projectLabel,
      activity_label: null,
      status: 'working',
      started_at: now,
      updated_at: now,
      duration_ms: 0,
      first_seen_at: now,
      last_event_at: now,
      last_observed_at: signal.observedAt,
      completed_at: null,
      closed_at: null,
      boot_id: this.bootId,
      row_version: 1
    }
  }

  private validateProjection(row: TaskRow, eventId: string): NormalizedExternalTaskEvent {
    return normalizedExternalTaskEventSchema.parse({
      eventId,
      source: row.source,
      externalRunId: row.external_run_id,
      projectLabel: row.project_label,
      activityLabel: row.activity_label,
      status: row.status,
      startedAt: row.started_at,
      updatedAt: row.updated_at,
      durationMs: row.duration_ms
    })
  }

  private insertTask(row: TaskRow, eventId: string): void {
    const projection = this.validateProjection(row, eventId)
    this.deps.db
      .prepare(
        `insert into external_tasks
         (id, source, installation_id, external_run_id, session_key, turn_key, turn_reliable,
          event_id, project_label, activity_label, status, started_at, updated_at, duration_ms,
          first_seen_at, last_event_at, last_observed_at, completed_at, closed_at, boot_id, row_version)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        row.id,
        row.source,
        row.installation_id,
        row.external_run_id,
        row.session_key,
        row.turn_key,
        row.turn_reliable,
        projection.eventId,
        projection.projectLabel,
        projection.activityLabel,
        projection.status,
        projection.startedAt,
        projection.updatedAt,
        projection.durationMs,
        row.first_seen_at,
        row.last_event_at,
        row.last_observed_at,
        row.completed_at,
        row.closed_at,
        row.boot_id,
        row.row_version
      )
  }

  private updateTask(row: TaskRow, eventId: string): void {
    const projection = this.validateProjection(row, eventId)
    this.deps.db
      .prepare(
        `update external_tasks
         set event_id = ?, project_label = ?, activity_label = ?, status = ?, updated_at = ?,
             duration_ms = ?, last_event_at = ?, last_observed_at = ?, completed_at = ?,
             closed_at = ?, boot_id = ?, row_version = ?
         where id = ?`
      )
      .run(
        projection.eventId,
        projection.projectLabel,
        projection.activityLabel,
        projection.status,
        projection.updatedAt,
        projection.durationMs,
        row.last_event_at,
        row.last_observed_at,
        row.completed_at,
        row.closed_at,
        row.boot_id,
        row.row_version,
        row.id
      )
  }

  private recordEvent(signal: HookSignal, eventId: string, externalRunId: string | null, now: number): void {
    this.deps.db
      .prepare(
        `insert into external_task_events
         (source, installation_id, event_id, delivery_id, external_run_id, kind, received_at, observed_at)
         values (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        signal.source,
        signal.installationId,
        eventId,
        signal.deliveryId,
        externalRunId,
        signal.kind,
        now,
        signal.observedAt
      )
  }

  private isDuplicate(signal: HookSignal, eventId: string): boolean {
    const byEvent = this.deps.db
      .prepare('select 1 from external_task_events where source = ? and installation_id = ? and event_id = ?')
      .get(signal.source, signal.installationId, eventId)
    if (byEvent !== undefined) return true
    const byDelivery = this.deps.db
      .prepare(
        'select 1 from external_task_events where source = ? and installation_id = ? and delivery_id = ? limit 1'
      )
      .get(signal.source, signal.installationId, signal.deliveryId)
    return byDelivery !== undefined
  }

  private hasToolEnd(row: TaskRow, toolUseKey: string): boolean {
    const endId = fitIdentifier(`toolEnd:${toolUseKey}`)
    const existing = this.deps.db
      .prepare(
        `select 1 from external_task_events
         where source = ? and installation_id = ? and event_id = ? and external_run_id = ?`
      )
      .get(row.source, row.installation_id, endId, row.external_run_id)
    return existing !== undefined
  }

  private eventIdFor(signal: HookSignal): string {
    if (signal.nativeEventKey !== undefined) return fitIdentifier(`native:${signal.nativeEventKey}`)
    switch (signal.kind) {
      case 'submit':
        return fitIdentifier(
          signal.turnKey === undefined ? `submit:${signal.deliveryId}` : `submit:${signal.turnKey}`
        )
      case 'toolStart':
        return fitIdentifier(
          signal.toolUseKey === undefined
            ? `toolStart:${signal.deliveryId}`
            : `toolStart:${signal.toolUseKey}`
        )
      case 'toolEnd':
        return fitIdentifier(
          signal.toolUseKey === undefined ? `toolEnd:${signal.deliveryId}` : `toolEnd:${signal.toolUseKey}`
        )
      case 'stop':
        return fitIdentifier(
          signal.turnKey === undefined ? `stop:${signal.deliveryId}` : `stop:${signal.turnKey}`
        )
      case 'wait':
        return fitIdentifier(`wait:${signal.deliveryId}`)
      case 'interrupt':
      case 'failure':
        return fitIdentifier(
          signal.turnKey === undefined
            ? `${signal.kind}:${signal.deliveryId}`
            : `${signal.kind}:${signal.turnKey}`
        )
      case 'sessionEnd':
        return fitIdentifier(
          signal.turnKey === undefined ? `sessionEnd:${signal.deliveryId}` : `sessionEnd:${signal.turnKey}`
        )
    }
  }

  private findTaskByRun(source: ExternalTaskSource, runId: string): TaskRow | undefined {
    return this.deps.db
      .prepare('select * from external_tasks where source = ? and external_run_id = ?')
      .get(source, runId) as TaskRow | undefined
  }

  private findSessionTask(signal: HookSignal): TaskRow | undefined {
    return this.deps.db
      .prepare(
        `select * from external_tasks
         where source = ? and installation_id = ? and session_key = ?
           and status in ('working', 'waiting')
         order by last_event_at desc, id desc
         limit 1`
      )
      .get(signal.source, signal.installationId, signal.sessionKey) as TaskRow | undefined
  }

  private findLatestClosedSessionTask(signal: HookSignal): TaskRow | undefined {
    return this.deps.db
      .prepare(
        `select * from external_tasks
         where source = ? and installation_id = ? and session_key = ? and closed_at is not null
         order by closed_at desc, id desc
         limit 1`
      )
      .get(signal.source, signal.installationId, signal.sessionKey) as TaskRow | undefined
  }

  private isExpired(row: TaskRow, now: number): boolean {
    return isActiveStatus(row.status) && now - row.last_event_at > ACTIVITY_TIMEOUT_MS
  }

  private durationAt(row: TaskRow, now: number): number {
    return Math.max(0, now - row.started_at)
  }

  private appendTaskUpdated(events: EventBuffer, row: TaskRow, ids: RequestIds): void {
    events.append({
      type: 'pet.task.updated',
      scopeKind: 'pet',
      scopeId: this.activePetId(),
      payload: {
        source: row.source,
        externalRunId: row.external_run_id,
        projectLabel: row.project_label,
        activityLabel: row.activity_label,
        status: row.status
      },
      requestId: ids.requestId,
      traceId: ids.traceId
    })
  }

  private appendTaskCompleted(events: EventBuffer, row: TaskRow, ids: RequestIds): void {
    events.append({
      type: 'pet.task.completed',
      scopeKind: 'pet',
      scopeId: this.activePetId(),
      payload: {
        source: row.source,
        externalRunId: row.external_run_id,
        projectLabel: row.project_label
      },
      requestId: ids.requestId,
      traceId: ids.traceId
    })
  }

  private emitSourceUpdated(events: EventBuffer, dto: ExternalTaskSourceDto, ids: RequestIds): void {
    events.append({
      type: 'pet.task.source.updated',
      scopeKind: 'pet',
      scopeId: this.activePetId(),
      payload: {
        source: dto.source,
        status: dto.status,
        available: dto.available,
        reasonCode: dto.reasonCode
      },
      requestId: ids.requestId,
      traceId: ids.traceId
    })
  }

  private markSourceSignal(
    source: ExternalTaskSource,
    now: number,
    ids: RequestIds,
    events: EventBuffer
  ): void {
    const current = this.sourceRow(source)
    this.deps.db
      .prepare(
        'update external_task_sources set ever_seen = 1, last_sync_at = ?, updated_at = ? where source = ?'
      )
      .run(now, now, source)
    if (current.ever_seen !== 1) {
      const next = this.sourceDto(this.sourceRow(source))
      this.emitSourceUpdated(events, next, ids)
    }
  }

  private requireReadySource(signal: HookSignal): void {
    const row = this.sourceRow(signal.source)
    if (
      row.enabled !== 1 ||
      row.config_state !== 'installed' ||
      row.installation_id !== signal.installationId ||
      !this.calibrated.has(signal.source)
    ) {
      throw new AppError('REQUEST_INVALID', { reason: 'source_not_ready' })
    }
  }

  private sourceRow(source: ExternalTaskSource): SourceRow {
    const row = this.deps.db.prepare('select * from external_task_sources where source = ?').get(source) as
      | SourceRow
      | undefined
    if (row === undefined) throw new AppError('RESOURCE_NOT_FOUND', { resource: 'externalTaskSource' })
    return row
  }

  private sourceStatus(row: SourceRow): ExternalTaskSourceStatus {
    if (row.config_state === 'unsupported') return 'unsupported'
    if (row.config_state === 'not_installed') return 'not_installed'
    if (row.config_state === 'pending_trust') return 'pending_trust'
    if (row.config_state === 'error') return 'error'
    if (row.enabled !== 1) return 'not_installed'
    if (!this.calibrated.has(row.source)) return 'installed'
    return row.ever_seen === 1 ? 'active' : 'installed'
  }

  private sourceDto(row: SourceRow): ExternalTaskSourceDto {
    const status = this.sourceStatus(row)
    const available = status === 'active'
    let reasonCode = row.reason_code
    if (available) {
      reasonCode = null
    } else if (status === 'installed') {
      reasonCode = 'AWAITING_SIGNAL'
    } else if (status === 'not_installed' && row.config_state === 'installed') {
      reasonCode = row.reason_code ?? 'SOURCE_DISABLED'
    }
    return externalTaskSourceDtoSchema.parse({
      source: row.source,
      enabled: row.enabled === 1,
      installationId: row.installation_id,
      configState: row.config_state,
      reasonCode,
      status,
      available,
      lastSyncAt: row.last_sync_at,
      rowVersion: row.row_version,
      updatedAt: row.updated_at
    })
  }

  private healthOf(row: SourceRow): ExternalTaskSourceHealth {
    const dto = this.sourceDto(row)
    return externalTaskSourceHealthSchema.parse({
      source: dto.source,
      status: dto.status,
      available: dto.available,
      reasonCode: dto.reasonCode,
      lastSyncAt: dto.lastSyncAt
    })
  }

  private descriptorPath(): string {
    return join(this.deps.dataDir, 'runtime', HOOK_RUNTIME_DESCRIPTOR_FILENAME)
  }

  private writeDescriptor(): void {
    const path = this.descriptorPath()
    if (this.baseUrl === null || this.credentials.size === 0) {
      rmSync(path, { force: true })
      return
    }
    const sources: HookRuntimeDescriptorFile['sources'] = {}
    for (const [source, entry] of this.credentials) {
      sources[source] = { installationId: entry.installationId, credential: entry.token }
    }
    const descriptor = hookRuntimeDescriptorFileSchema.parse({
      schemaVersion: 'hook-runtime/1',
      baseUrl: this.baseUrl,
      sources
    })
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    const tmp = `${path}.${process.pid}.tmp`
    writeFileSync(tmp, JSON.stringify(descriptor), { encoding: 'utf8', mode: 0o600 })
    chmodSync(tmp, 0o600)
    renameSync(tmp, path)
  }

  private maybeCleanup(now: number): void {
    if (this.lastCleanupAt !== 0 && now - this.lastCleanupAt < CLEANUP_INTERVAL_MS) return
    this.lastCleanupAt = now
    const cutoff = now - RETENTION_MS
    for (let index = 0; index < CLEANUP_MAX_BATCHES; index += 1) {
      const result = this.deps.db
        .prepare(
          `delete from external_task_events
           where rowid in (select rowid from external_task_events where received_at < ? limit ?)`
        )
        .run(cutoff, CLEANUP_BATCH_LIMIT)
      if (result.changes < CLEANUP_BATCH_LIMIT) break
    }
    for (let index = 0; index < CLEANUP_MAX_BATCHES; index += 1) {
      const result = this.deps.db
        .prepare(
          `delete from external_tasks
           where id in (select id from external_tasks where last_event_at < ? order by last_event_at limit ?)`
        )
        .run(cutoff, CLEANUP_BATCH_LIMIT)
      if (result.changes < CLEANUP_BATCH_LIMIT) break
    }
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
