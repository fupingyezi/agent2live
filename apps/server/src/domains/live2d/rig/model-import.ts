import type Database from 'better-sqlite3'
import { hashCanonical, isId, newId, sha256Hex } from '@agent2live/contracts'
import { AppError } from '../../../platform/errors'
import type { EventStore } from '../../../platform/events/store'
import type { AuditService } from '../../../platform/services/audit'
import type { Clock } from '../../../platform/services/clock'
import { withEvents, type EventBuffer } from '../../../platform/services/events-buffer'
import type { IdempotencyService } from '../../../platform/services/idempotency'
import type { RequestIds } from '../../../platform/services/request-ids'
import { buildValidationSummary } from '../builds'
import { insertModelArtifact } from './artifacts'
import type { ModelArchiveLimits } from './model-archive'
import {
  asModelImportError,
  importValidationEvidence,
  MODEL_CUBISM_CORE_VERSION,
  MODEL_IMPORT_MAX_ARCHIVE_BYTES,
  MODEL_IMPORT_SCHEMA_VERSION,
  MODEL_IMPORT_SOURCE_KIND,
  MODEL_IMPORT_VALIDATION_SCHEMA_VERSION,
  ModelImportSessionService,
  type InspectedModelPackage,
  type ModelImportFileEntry,
  type ModelImportManifest,
  type ModelImportValidationEvidence
} from './model-import-session'
import type { ModelBundleStore } from './model-bundle-store'
import { MODEL_RUNTIME_VERSION, type ModelValidation } from './validation'

export {
  MODEL_IMPORT_MAX_ARCHIVE_BYTES,
  MODEL_IMPORT_SCHEMA_VERSION,
  MODEL_IMPORT_SOURCE_KIND,
  MODEL_IMPORT_VALIDATION_SCHEMA_VERSION,
  type ModelImportFileEntry,
  type ModelImportManifest,
  type ModelImportValidationEvidence
}

export const LIVE2D_MODEL_IMPORT_JOB_TYPE = 'live2d.model_import'

/** 外部包不经过 Binder，构建行用固定标记区分输入来源。 */
export const EXTERNAL_IMPORT_BINDER_VERSION = 'external-import'

export interface ExternalModelImportResult {
  buildId: string
  artifactId: string
  jobId: string
}

/** replay 标记只用于选择 HTTP 创建语义，不写入幂等响应体。 */
export interface ExternalModelImportResponse extends ExternalModelImportResult {
  replayed: boolean
}

export interface ExternalModelImportServiceDeps {
  db: Database.Database
  clock: Clock
  audit: AuditService
  events: EventStore
  idempotency: IdempotencyService
  bundles: ModelBundleStore
  /** 每个构建独占一个暂存目录；归档内容只写入该隔离目录。 */
  importRoot: string
  limits?: Partial<ModelArchiveLimits>
  maxArchiveBytes?: number
}

interface VersionRow {
  id: string
  live2d_project_id: string
}

/**
 * 外部模型包导入在请求内同步完成：ZIP 读取与解压都有固定上限，构建写入后即为
 * validation_pending，后续体验验收与交付沿用绑定构建的同一状态机。
 * 构建行要求 job 外键，这里在同一事务写入一条已成功的 live2d.model_import 任务
 * 作为审计锚点；它不进入队列，worker 永远不会认领它。
 */
export class ExternalModelImportService {
  private readonly maxArchiveBytes: number

  private readonly sessions: ModelImportSessionService

  constructor(private readonly deps: ExternalModelImportServiceDeps) {
    this.maxArchiveBytes = deps.maxArchiveBytes ?? MODEL_IMPORT_MAX_ARCHIVE_BYTES
    this.sessions = new ModelImportSessionService({
      bundles: deps.bundles,
      importRoot: deps.importRoot,
      ...(deps.limits === undefined ? {} : { limits: deps.limits }),
      ...(deps.maxArchiveBytes === undefined ? {} : { maxArchiveBytes: deps.maxArchiveBytes })
    })
  }

  async importZip(
    projectVersionId: string,
    bytes: Uint8Array,
    idempotencyKey: string,
    ids: RequestIds
  ): Promise<ExternalModelImportResult> {
    const { buildId, artifactId, jobId } = await this.importZipWithStatus(
      projectVersionId,
      bytes,
      idempotencyKey,
      ids
    )
    return { buildId, artifactId, jobId }
  }

  /** HTTP 层需要区分创建与幂等重放；领域调用方只关心三类标识时使用 importZip。 */
  async importZipWithStatus(
    projectVersionId: string,
    bytes: Uint8Array,
    idempotencyKey: string,
    ids: RequestIds
  ): Promise<ExternalModelImportResponse> {
    if (bytes.byteLength === 0) {
      throw new AppError('MODEL_QC_FAILED', { blockers: ['archive is empty'] })
    }
    if (bytes.byteLength > this.maxArchiveBytes) {
      throw new AppError('PAYLOAD_TOO_LARGE', { limitBytes: this.maxArchiveBytes })
    }
    const archiveSha256 = sha256Hex(bytes)
    const requestHash = hashCanonical({
      schemaVersion: MODEL_IMPORT_SCHEMA_VERSION,
      projectVersionId,
      archiveSha256
    })
    const result = this.deps.idempotency.run(
      `live2d.modelImport:${projectVersionId}`,
      idempotencyKey,
      requestHash,
      () => ({
        status: 201,
        body: this.createImport(projectVersionId, bytes, archiveSha256, ids)
      })
    )
    return { ...(result.response.body as ExternalModelImportResult), replayed: result.replayed }
  }

  private createImport(
    projectVersionId: string,
    bytes: Uint8Array,
    archiveSha256: string,
    ids: RequestIds
  ): ExternalModelImportResult {
    const version = this.requireVersion(projectVersionId)
    const buildId = newId('modelBuild')
    const jobId = newId('job')
    const artifactId = newId('modelArtifact')
    const inspected = this.sessions.inspect(bytes, buildId)

    try {
      const { validation, entry, stored, contentDigest } = inspected
      const manifest: ModelImportManifest = {
        schemaVersion: MODEL_IMPORT_SCHEMA_VERSION,
        sourceKind: MODEL_IMPORT_SOURCE_KIND,
        live2dProjectVersionId: projectVersionId,
        archiveSha256,
        entry,
        files: inspected.manifestFiles,
        cubismCoreVersion: MODEL_CUBISM_CORE_VERSION,
        runtimeVersion: MODEL_RUNTIME_VERSION,
        validation: importValidationEvidence(validation, entry)
      }
      const inputHash = hashCanonical(manifest)
      this.persistImport({
        projectVersionId,
        version,
        buildId,
        artifactId,
        jobId,
        inspected,
        manifest,
        inputHash,
        archiveSha256,
        ids
      })
      return { buildId, artifactId, jobId }
    } catch (error) {
      this.sessions.discard(inspected.importDir)
      throw asModelImportError(error)
    }
  }

  private persistImport(input: {
    projectVersionId: string
    version: VersionRow
    buildId: string
    artifactId: string
    jobId: string
    inspected: InspectedModelPackage
    manifest: ModelImportManifest
    inputHash: string
    archiveSha256: string
    ids: RequestIds
  }): void {
    const { projectVersionId, version, buildId, artifactId, jobId, inspected, manifest, inputHash } = input
    const { validation, entry, stored, contentDigest } = inspected
    const now = this.deps.clock.now()
    withEvents(this.deps.db, this.deps.events, (events) => {
      this.insertImportJob(buildId, artifactId, jobId, now)
      const bundleId = this.ensureBundle(inspected, now)
      this.insertImportedBuild({
        buildId,
        projectVersionId,
        jobId,
        manifest,
        validation,
        inputHash,
        now
      })
      insertModelArtifact(this.deps.db, artifactId, {
        source: { kind: 'model_build', id: buildId },
        bundleId,
        entry,
        contentDigest,
        mocVersion: validation.mocVersion,
        cubismCoreVersion: MODEL_CUBISM_CORE_VERSION,
        runtimeVersion: MODEL_RUNTIME_VERSION,
        capabilities: validation.capabilities
      })
      this.deps.audit.append({
        actor: { kind: 'local-user' },
        action: 'model_build.imported',
        targetType: 'model_build',
        targetId: buildId,
        outcome: 'success',
        requestId: input.ids.requestId,
        traceId: input.ids.traceId,
        metadata: {
          live2dProjectVersionId: projectVersionId,
          sourceKind: MODEL_IMPORT_SOURCE_KIND,
          status: 'validation_pending',
          jobId,
          artifactId,
          entry,
          mocVersion: validation.mocVersion,
          archiveSha256: input.archiveSha256,
          bundleSha256: stored.sha256,
          fileCount: inspected.files.length
        }
      })
      this.appendImportEvents(events, {
        version,
        projectVersionId,
        buildId,
        artifactId,
        jobId,
        inspected,
        inputHash,
        archiveSha256: input.archiveSha256,
        ids: input.ids
      })
    })
  }

  private insertImportJob(buildId: string, artifactId: string, jobId: string, now: number): void {
    this.deps.db
      .prepare(
        `insert into jobs
         (id, type, status, payload_json, payload_hash, attempts, max_attempts, side_effect,
          result_json, created_at, updated_at)
         values (?, ?, 'succeeded', ?, ?, 1, 1, 'idempotent', ?, ?, ?)`
      )
      .run(
        jobId,
        LIVE2D_MODEL_IMPORT_JOB_TYPE,
        JSON.stringify({ buildId }),
        hashCanonical({ buildId }),
        JSON.stringify({ buildId, artifactId }),
        now,
        now
      )
  }

  private ensureBundle(inspected: InspectedModelPackage, now: number): string {
    const existing = this.deps.db
      .prepare('select id from model_bundles where sha256 = ?')
      .get(inspected.stored.sha256) as { id: string } | undefined
    if (existing) return existing.id
    const bundleId = newId('modelBundle')
    this.deps.db
      .prepare(
        `insert into model_bundles (id, sha256, byte_size, storage_key, entry, created_at)
         values (?, ?, ?, ?, ?, ?)`
      )
      .run(
        bundleId,
        inspected.stored.sha256,
        inspected.stored.byteSize,
        inspected.stored.storageKey,
        inspected.entry,
        now
      )
    return bundleId
  }

  private insertImportedBuild(input: {
    buildId: string
    projectVersionId: string
    jobId: string
    manifest: ModelImportManifest
    validation: ModelValidation
    inputHash: string
    now: number
  }): void {
    this.deps.db
      .prepare(
        `insert into model_builds
         (id, live2d_project_version_id, source_kind, binding_ready_psd_asset_id,
          preparation_document_hash, layer_state_json, rig_state_json, canvas_transform_json,
          input_manifest_json, input_hash, model_manifest_hash, binder_version, status,
          stage_validation_json, job_id, row_version, created_at, finished_at)
         values (?, ?, 'external_import', null, ?, '{}', '{}', '{}', ?, ?, ?, ?, 'validation_pending',
          ?, ?, 1, ?, ?)`
      )
      .run(
        input.buildId,
        input.projectVersionId,
        this.preparationDocumentHash(input.projectVersionId),
        JSON.stringify(input.manifest),
        input.inputHash,
        input.inputHash,
        EXTERNAL_IMPORT_BINDER_VERSION,
        JSON.stringify(buildValidationSummary(input.validation)),
        input.jobId,
        input.now,
        input.now
      )
  }

  private appendImportEvents(
    events: EventBuffer,
    input: {
      version: VersionRow
      projectVersionId: string
      buildId: string
      artifactId: string
      jobId: string
      inspected: InspectedModelPackage
      inputHash: string
      archiveSha256: string
      ids: RequestIds
    }
  ): void {
    const common = {
      scopeKind: 'project' as const,
      scopeId: input.version.live2d_project_id,
      requestId: input.ids.requestId,
      traceId: input.ids.traceId
    }
    events.append({
      type: 'live2d.model_build.created',
      ...common,
      payload: {
        buildId: input.buildId,
        live2dProjectId: input.version.live2d_project_id,
        versionId: input.projectVersionId,
        sourceKind: MODEL_IMPORT_SOURCE_KIND,
        status: 'validation_pending',
        jobId: input.jobId,
        inputHash: input.inputHash,
        archiveSha256: input.archiveSha256,
        entry: input.inspected.entry
      }
    })
    events.append({
      type: 'live2d.model_build.validation_pending',
      ...common,
      payload: {
        buildId: input.buildId,
        live2dProjectId: input.version.live2d_project_id,
        versionId: input.projectVersionId,
        jobId: input.jobId,
        status: 'validation_pending',
        artifactId: input.artifactId,
        entry: input.inspected.entry,
        mocVersion: input.inspected.validation.mocVersion,
        bundleSha256: input.inspected.stored.sha256
      }
    })
  }

  private requireVersion(projectVersionId: string): VersionRow {
    if (!isId('live2dProjectVersion', projectVersionId)) {
      throw new AppError('RESOURCE_NOT_FOUND', { resource: 'live2dProjectVersion' })
    }
    const row = this.deps.db
      .prepare('select id, live2d_project_id from live2d_project_versions where id = ?')
      .get(projectVersionId) as VersionRow | undefined
    if (!row) throw new AppError('RESOURCE_NOT_FOUND', { resource: 'live2dProjectVersion' })
    return row
  }

  /** 导入不依赖准备文档；存在时冻结其 hash，缺失时用版本上下文摘要满足快照字段。 */
  private preparationDocumentHash(projectVersionId: string): string {
    const row = this.deps.db
      .prepare(
        `select content_hash from live2d_documents
         where live2d_project_version_id = ? and kind = 'preparation'`
      )
      .get(projectVersionId) as { content_hash: string } | undefined
    return (
      row?.content_hash ??
      hashCanonical({ schemaVersion: MODEL_IMPORT_SCHEMA_VERSION, live2dProjectVersionId: projectVersionId })
    )
  }
}
