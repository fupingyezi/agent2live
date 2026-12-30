import type Database from 'better-sqlite3'
import { z } from 'zod'
import {
  LIVE2D_DOCUMENT_KINDS,
  createLive2DRigDocumentState,
  createLive2DProjectInputSchema,
  createLive2DProjectVersionInputSchema,
  isId,
  newId,
  type Live2DDocumentDto,
  type Live2DDocumentKind,
  type Live2DProjectDto,
  type Live2DProjectVersionDto,
  type Live2DStage
} from '@agent2live/contracts'
import { AppError } from '../../platform/errors'
import type { EventStore } from '../../platform/events/store'
import type { AuditService } from '../../platform/services/audit'
import type { Clock } from '../../platform/services/clock'
import { withEvents, type EventBuffer } from '../../platform/services/events-buffer'
import type { RequestIds } from '../../platform/services/request-ids'
import { canMoveLive2DStage, hashLive2DDocumentState } from './state'

export type CreateLive2DProjectInput = z.infer<typeof createLive2DProjectInputSchema>

export type CreateLive2DProjectVersionInput = z.infer<typeof createLive2DProjectVersionInputSchema>

const DEFAULT_PROJECT_TITLE = 'Live2D 制作'

interface ProjectRow {
  id: string
  art_project_id: string
  title: string
  active_version_id: string | null
  created_at: number
  updated_at: number
  row_version: number
}

interface ArtProjectSourceRow {
  id: string
  active_version_id: string | null
  deleted_at: number | null
}

interface VersionRow {
  id: string
  live2d_project_id: string
  parent_version_id: string | null
  source_art_version_id: string
  source_art_version_number: number
  version_number: number
  stage: Live2DStage
  created_at: number
  updated_at: number
  row_version: number
}

export interface DocumentRow {
  id: string
  live2d_project_version_id: string
  kind: Live2DDocumentKind
  state_json: string
  content_hash: string
  created_at: number
  updated_at: number
  row_version: number
}

const VERSION_COLUMNS = `v.id, v.live2d_project_id, v.parent_version_id, v.source_art_version_id,
  v.version_number, v.stage, v.created_at, v.updated_at, v.row_version,
  a.version_number as source_art_version_number`

export function parseDocumentState(json: string): Record<string, unknown> {
  let value: unknown
  try {
    value = JSON.parse(json)
  } catch {
    throw new AppError('SYS_INTERNAL', { reason: 'document state is not valid JSON' })
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new AppError('SYS_INTERNAL', { reason: 'document state is not an object' })
  }
  return value as Record<string, unknown>
}

function toProjectDto(row: ProjectRow): Live2DProjectDto {
  return {
    id: row.id,
    artProjectId: row.art_project_id,
    title: row.title,
    activeVersionId: row.active_version_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    rowVersion: row.row_version
  }
}

function toVersionDto(row: VersionRow): Live2DProjectVersionDto {
  return {
    id: row.id,
    live2dProjectId: row.live2d_project_id,
    parentVersionId: row.parent_version_id,
    sourceArtVersionId: row.source_art_version_id,
    sourceArtVersionNumber: row.source_art_version_number,
    versionNumber: row.version_number,
    stage: row.stage,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    rowVersion: row.row_version
  }
}

export function toDocumentDto(row: DocumentRow): Live2DDocumentDto {
  return {
    id: row.id,
    live2dProjectVersionId: row.live2d_project_version_id,
    kind: row.kind,
    state: parseDocumentState(row.state_json),
    contentHash: row.content_hash,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    rowVersion: row.row_version
  }
}

export interface Live2DProjectServiceDeps {
  db: Database.Database
  clock: Clock
  audit: AuditService
  events: EventStore
}

export class Live2DProjectService {
  constructor(private readonly deps: Live2DProjectServiceDeps) {}

  getProject(projectId: string): Live2DProjectDto {
    this.requireWellFormed('live2dProject', projectId)
    const row = this.deps.db.prepare('select * from live2d_projects where id = ?').get(projectId) as
      | ProjectRow
      | undefined
    if (!row) throw new AppError('RESOURCE_NOT_FOUND', { resource: 'live2dProject' })
    return toProjectDto(row)
  }

  listProjects(artProjectId: string): Live2DProjectDto[] {
    this.requireWellFormed('artProject', artProjectId)
    const artProject = this.deps.db
      .prepare('select id, active_version_id, deleted_at from art_projects where id = ?')
      .get(artProjectId) as ArtProjectSourceRow | undefined
    if (!artProject) throw new AppError('RESOURCE_NOT_FOUND', { resource: 'artProject' })
    if (artProject.deleted_at !== null) {
      throw new AppError('RESOURCE_DELETED', { resource: 'artProject' })
    }
    const rows = this.deps.db
      .prepare('select * from live2d_projects where art_project_id = ? order by created_at, id limit 1')
      .all(artProjectId) as ProjectRow[]
    return rows.map((row) => toProjectDto(row))
  }

  getVersion(versionId: string): Live2DProjectVersionDto {
    return toVersionDto(this.requireVersionRow(versionId))
  }

  listVersions(projectId: string): Live2DProjectVersionDto[] {
    this.getProject(projectId)
    const rows = this.deps.db
      .prepare(
        `select ${VERSION_COLUMNS}
         from live2d_project_versions v
         join art_versions a on a.id = v.source_art_version_id
         where v.live2d_project_id = ?
         order by v.version_number desc`
      )
      .all(projectId) as VersionRow[]
    return rows.map((row) => toVersionDto(row))
  }

  listDocuments(versionId: string): Live2DDocumentDto[] {
    this.getVersion(versionId)
    const rows = this.deps.db
      .prepare(
        `select * from live2d_documents
         where live2d_project_version_id = ?
         order by case kind when 'preparation' then 0 when 'layers' then 1 else 2 end`
      )
      .all(versionId) as DocumentRow[]
    return rows.map((row) => toDocumentDto(row))
  }

  createProject(artProjectId: string, input: CreateLive2DProjectInput, ids: RequestIds): Live2DProjectDto {
    return withEvents(this.deps.db, this.deps.events, (events) => {
      const source = this.requireArtProjectSource(artProjectId)
      const [existing] = this.listProjects(artProjectId)
      if (existing) return existing
      const now = this.deps.clock.now()
      const projectId = newId('live2dProject')
      const versionId = newId('live2dProjectVersion')
      this.deps.db
        .prepare(
          `insert into live2d_projects
           (id, art_project_id, title, active_version_id, created_at, updated_at, row_version)
           values (?, ?, ?, null, ?, ?, 1)`
        )
        .run(projectId, artProjectId, input.title ?? DEFAULT_PROJECT_TITLE, now, now)
      this.insertVersion({
        id: versionId,
        projectId,
        parentVersionId: null,
        sourceArtVersionId: source.id,
        versionNumber: 1,
        now
      })
      this.insertEmptyDocuments(versionId, now)
      this.deps.db
        .prepare(
          `update live2d_projects
           set active_version_id = ?, updated_at = ?, row_version = row_version + 1
           where id = ?`
        )
        .run(versionId, now, projectId)
      this.deps.audit.append({
        actor: { kind: 'local-user' },
        action: 'live2d_project.created',
        targetType: 'live2d_project',
        targetId: projectId,
        outcome: 'success',
        requestId: ids.requestId,
        traceId: ids.traceId,
        metadata: {
          artProjectId,
          versionId,
          sourceArtVersionId: source.id,
          documentCount: LIVE2D_DOCUMENT_KINDS.length
        }
      })
      events.append({
        type: 'live2d.project.created',
        scopeKind: 'project',
        scopeId: artProjectId,
        payload: { live2dProjectId: projectId, versionId, sourceArtVersionId: source.id },
        requestId: ids.requestId,
        traceId: ids.traceId
      })
      return this.getProject(projectId)
    })
  }

  createVersion(
    projectId: string,
    input: CreateLive2DProjectVersionInput,
    expectedRowVersion: number,
    ids: RequestIds
  ): Live2DProjectVersionDto {
    return withEvents(this.deps.db, this.deps.events, (events) => {
      const project = this.requireProjectRow(projectId, expectedRowVersion)
      const source = this.requireSourceVersion(project, input.sourceArtVersionId)
      if (!input.allowDuplicateSource) {
        const existing = this.deps.db
          .prepare(
            `select id from live2d_project_versions
             where live2d_project_id = ? and source_art_version_id = ?`
          )
          .get(projectId, source.id) as { id: string } | undefined
        if (existing) {
          throw new AppError('LIVE2D_VERSION_ALREADY_EXISTS', {
            sourceArtVersionId: source.id,
            existingVersionId: existing.id
          })
        }
      }
      const now = this.deps.clock.now()
      const versionId = newId('live2dProjectVersion')
      const versionNumber = this.nextVersionNumber(projectId)
      this.insertVersion({
        id: versionId,
        projectId,
        parentVersionId: project.active_version_id,
        sourceArtVersionId: source.id,
        versionNumber,
        now
      })
      this.insertEmptyDocuments(versionId, now)
      this.bumpActiveVersion(projectId, versionId, expectedRowVersion, now)
      this.deps.audit.append({
        actor: { kind: 'local-user' },
        action: 'live2d_version.created',
        targetType: 'live2d_project_version',
        targetId: versionId,
        outcome: 'success',
        requestId: ids.requestId,
        traceId: ids.traceId,
        metadata: {
          live2dProjectId: projectId,
          sourceArtVersionId: source.id,
          parentVersionId: project.active_version_id,
          versionNumber,
          documentCount: LIVE2D_DOCUMENT_KINDS.length
        }
      })
      events.append({
        type: 'live2d.version.created',
        scopeKind: 'project',
        scopeId: projectId,
        payload: {
          live2dProjectId: projectId,
          versionId,
          parentVersionId: project.active_version_id,
          sourceArtVersionId: source.id,
          versionNumber
        },
        requestId: ids.requestId,
        traceId: ids.traceId
      })
      return this.getVersion(versionId)
    })
  }

  openVersion(
    projectId: string,
    versionId: string,
    expectedRowVersion: number,
    ids: RequestIds
  ): Live2DProjectDto {
    return withEvents(this.deps.db, this.deps.events, (events) => {
      const project = this.requireProjectRow(projectId, expectedRowVersion)
      const version = this.requireVersionRow(versionId)
      if (version.live2d_project_id !== projectId) {
        throw new AppError('RESOURCE_NOT_FOUND', { resource: 'live2dProjectVersion' })
      }
      if (project.active_version_id === versionId) return this.getProject(projectId)
      const now = this.deps.clock.now()
      this.bumpActiveVersion(projectId, versionId, expectedRowVersion, now)
      this.deps.audit.append({
        actor: { kind: 'local-user' },
        action: 'live2d_version.opened',
        targetType: 'live2d_project',
        targetId: projectId,
        outcome: 'success',
        requestId: ids.requestId,
        traceId: ids.traceId,
        metadata: { versionId, previousVersionId: project.active_version_id }
      })
      events.append({
        type: 'live2d.version.opened',
        scopeKind: 'project',
        scopeId: projectId,
        payload: {
          live2dProjectId: projectId,
          versionId,
          previousVersionId: project.active_version_id
        },
        requestId: ids.requestId,
        traceId: ids.traceId
      })
      return this.getProject(projectId)
    })
  }

  setStage(
    versionId: string,
    to: Live2DStage,
    expectedRowVersion: number,
    ids: RequestIds,
    existingEvents?: EventBuffer
  ): Live2DProjectVersionDto {
    const write = (events: EventBuffer): Live2DProjectVersionDto => {
      const version = this.requireVersionRow(versionId)
      if (version.row_version !== expectedRowVersion) {
        throw new AppError('ROW_VERSION_CONFLICT', {
          expected: expectedRowVersion,
          actual: version.row_version
        })
      }
      if (version.stage === to) return toVersionDto(version)
      if (!canMoveLive2DStage(version.stage, to)) {
        throw new AppError('REQUEST_INVALID', {
          reason: `invalid stage transition from ${version.stage} to ${to}`
        })
      }
      // 通用阶段推进不能绕过准备完成：只有 markReady 先写入 ready 的文档才允许进入分层。
      if (version.stage === 'preparation' && to === 'layers' && !this.preparationIsReady(versionId)) {
        throw new AppError('REQUEST_INVALID', {
          reason: 'preparation must be ready before advancing to layers'
        })
      }
      const now = this.deps.clock.now()
      const changed = this.deps.db
        .prepare(
          `update live2d_project_versions
           set stage = ?, updated_at = ?, row_version = row_version + 1
           where id = ? and row_version = ?`
        )
        .run(to, now, versionId, expectedRowVersion)
      if (changed.changes !== 1) {
        throw new AppError('ROW_VERSION_CONFLICT', { expected: expectedRowVersion })
      }
      this.deps.audit.append({
        actor: { kind: 'local-user' },
        action: 'live2d_stage.changed',
        targetType: 'live2d_project_version',
        targetId: versionId,
        outcome: 'success',
        requestId: ids.requestId,
        traceId: ids.traceId,
        metadata: {
          live2dProjectId: version.live2d_project_id,
          fromStage: version.stage,
          toStage: to
        }
      })
      events.append({
        type: 'live2d.stage.changed',
        scopeKind: 'project',
        scopeId: version.live2d_project_id,
        payload: {
          live2dProjectId: version.live2d_project_id,
          versionId,
          fromStage: version.stage,
          toStage: to
        },
        requestId: ids.requestId,
        traceId: ids.traceId
      })
      return this.getVersion(versionId)
    }
    return existingEvents === undefined
      ? withEvents(this.deps.db, this.deps.events, write)
      : write(existingEvents)
  }

  /** 准备文档的 ready 标记是阶段推进的唯一凭据；缺失文档按未完成处理。 */
  private preparationIsReady(versionId: string): boolean {
    const row = this.deps.db
      .prepare(
        `select state_json from live2d_documents
         where live2d_project_version_id = ? and kind = 'preparation'`
      )
      .get(versionId) as { state_json: string } | undefined
    if (!row) return false
    try {
      return parseDocumentState(row.state_json).ready === true
    } catch {
      return false
    }
  }

  private requireWellFormed(
    kind: 'artProject' | 'live2dProject' | 'live2dProjectVersion',
    value: string
  ): void {
    if (!isId(kind, value)) {
      throw new AppError('RESOURCE_NOT_FOUND', { resource: kind })
    }
  }

  private requireArtProjectSource(artProjectId: string): { id: string } {
    this.requireWellFormed('artProject', artProjectId)
    const artProject = this.deps.db
      .prepare('select id, active_version_id, deleted_at from art_projects where id = ?')
      .get(artProjectId) as ArtProjectSourceRow | undefined
    if (!artProject || artProject.deleted_at !== null || artProject.active_version_id === null) {
      throw new AppError('LIVE2D_SOURCE_UNAVAILABLE', { artProjectId })
    }
    const source = this.deps.db
      .prepare('select id, art_project_id from art_versions where id = ?')
      .get(artProject.active_version_id) as { id: string; art_project_id: string } | undefined
    if (!source || source.art_project_id !== artProjectId) {
      throw new AppError('LIVE2D_SOURCE_UNAVAILABLE', { artProjectId })
    }
    return { id: source.id }
  }

  private requireSourceVersion(project: ProjectRow, sourceArtVersionId: string): { id: string } {
    const source = this.deps.db
      .prepare('select id, art_project_id from art_versions where id = ?')
      .get(sourceArtVersionId) as { id: string; art_project_id: string } | undefined
    if (!source || source.art_project_id !== project.art_project_id) {
      throw new AppError('LIVE2D_SOURCE_UNAVAILABLE', { artProjectId: project.art_project_id })
    }
    return { id: source.id }
  }

  private requireProjectRow(projectId: string, expectedRowVersion?: number): ProjectRow {
    this.requireWellFormed('live2dProject', projectId)
    const row = this.deps.db.prepare('select * from live2d_projects where id = ?').get(projectId) as
      | ProjectRow
      | undefined
    if (!row) throw new AppError('RESOURCE_NOT_FOUND', { resource: 'live2dProject' })
    if (expectedRowVersion !== undefined && row.row_version !== expectedRowVersion) {
      throw new AppError('ROW_VERSION_CONFLICT', {
        expected: expectedRowVersion,
        actual: row.row_version
      })
    }
    return row
  }

  private requireVersionRow(versionId: string): VersionRow {
    this.requireWellFormed('live2dProjectVersion', versionId)
    const row = this.deps.db
      .prepare(
        `select ${VERSION_COLUMNS}
         from live2d_project_versions v
         join art_versions a on a.id = v.source_art_version_id
         where v.id = ?`
      )
      .get(versionId) as VersionRow | undefined
    if (!row) throw new AppError('RESOURCE_NOT_FOUND', { resource: 'live2dProjectVersion' })
    return row
  }

  private nextVersionNumber(projectId: string): number {
    const row = this.deps.db
      .prepare(
        `select coalesce(max(version_number), 0) + 1 as next
         from live2d_project_versions where live2d_project_id = ?`
      )
      .get(projectId) as { next: number }
    return row.next
  }

  private insertVersion(input: {
    id: string
    projectId: string
    parentVersionId: string | null
    sourceArtVersionId: string
    versionNumber: number
    now: number
  }): void {
    this.deps.db
      .prepare(
        `insert into live2d_project_versions
         (id, live2d_project_id, parent_version_id, source_art_version_id, version_number, stage,
          created_at, updated_at, row_version)
         values (?, ?, ?, ?, ?, 'preparation', ?, ?, 1)`
      )
      .run(
        input.id,
        input.projectId,
        input.parentVersionId,
        input.sourceArtVersionId,
        input.versionNumber,
        input.now,
        input.now
      )
  }

  private insertEmptyDocuments(versionId: string, now: number): void {
    const insert = this.deps.db.prepare(
      `insert into live2d_documents
       (id, live2d_project_version_id, kind, state_json, content_hash, created_at, updated_at, row_version)
       values (?, ?, ?, ?, ?, ?, ?, 1)`
    )
    for (const kind of LIVE2D_DOCUMENT_KINDS) {
      const state = kind === 'rig' ? createLive2DRigDocumentState() : {}
      insert.run(
        newId('live2dDocument'),
        versionId,
        kind,
        JSON.stringify(state),
        hashLive2DDocumentState(state),
        now,
        now
      )
    }
  }

  private bumpActiveVersion(
    projectId: string,
    versionId: string,
    expectedRowVersion: number,
    now: number
  ): void {
    const changed = this.deps.db
      .prepare(
        `update live2d_projects
         set active_version_id = ?, updated_at = ?, row_version = row_version + 1
         where id = ? and row_version = ?`
      )
      .run(versionId, now, projectId, expectedRowVersion)
    if (changed.changes !== 1) {
      const row = this.deps.db
        .prepare('select row_version from live2d_projects where id = ?')
        .get(projectId) as { row_version: number } | undefined
      throw new AppError('ROW_VERSION_CONFLICT', {
        expected: expectedRowVersion,
        actual: row?.row_version ?? expectedRowVersion
      })
    }
  }
}
