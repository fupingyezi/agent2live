import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import type Database from 'better-sqlite3'
import { hashCanonical, isId, newId, sha256Hex } from '@agent2live/contracts'
import { AppError } from '../../../platform/errors'
import type { EventStore } from '../../../platform/events/store'
import type { AuditService } from '../../../platform/services/audit'
import type { Clock } from '../../../platform/services/clock'
import { withEvents } from '../../../platform/services/events-buffer'
import type { IdempotencyService } from '../../../platform/services/idempotency'
import type { RequestIds } from '../../../platform/services/request-ids'
import { buildValidationSummary } from '../builds'
import {
  DEFAULT_MODEL_ARCHIVE_LIMITS,
  ModelArchiveError,
  normalizeModelPath,
  readZipArchive,
  type ModelArchiveFile,
  type ModelArchiveLimits
} from './model-archive'
import type { ModelBundleStore } from './model-bundle-store'
import {
  MODEL_CUBISM_CORE_VERSION,
  MODEL_RUNTIME_VERSION,
  modelBundleError,
  validateModelBundle,
  type ModelCapabilities,
  type ModelValidation
} from './validation'

export const LIVE2D_MODEL_IMPORT_JOB_TYPE = 'live2d.model_import'

/** 外部包不经过 Binder，构建行用固定标记区分输入来源。 */
export const EXTERNAL_IMPORT_BINDER_VERSION = 'external-import'

export const MODEL_IMPORT_SCHEMA_VERSION = 'live2d-model-import/1'

export const MODEL_IMPORT_VALIDATION_SCHEMA_VERSION = 'live2d-model-import-validation/1'

export const MODEL_IMPORT_SOURCE_KIND = 'external_import'

/** 单次上传的归档字节上限；解压后的文件族另有独立的容量限制。 */
export const MODEL_IMPORT_MAX_ARCHIVE_BYTES = 128 * 1024 * 1024

export interface ModelImportFileEntry {
  path: string
  size: number
  sha256: string
}

export interface ModelImportValidationEvidence {
  schemaVersion: string
  entry: string
  mocVersion: number
  capabilities: ModelCapabilities
  parameters: string[]
  requiredParameters: string[]
  warnings: string[]
}

export interface ModelImportManifest {
  schemaVersion: string
  sourceKind: typeof MODEL_IMPORT_SOURCE_KIND
  live2dProjectVersionId: string
  archiveSha256: string
  entry: string
  files: ModelImportFileEntry[]
  cubismCoreVersion: string
  runtimeVersion: string
  validation: ModelImportValidationEvidence
}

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

/** 路径越界在读取归档时已经拒绝；写盘前再按暂存根复核一次，避免依赖单一检查点。 */
function stagedPath(root: string, relativePath: string): string {
  const target = resolve(root, relativePath)
  const rel = relative(root, target)
  if (rel.length === 0 || rel.startsWith('..') || isAbsolute(rel)) {
    throw new ModelArchiveError(
      'PATH_UNSAFE',
      relativePath,
      `archive path escapes the staging root: ${relativePath}`
    )
  }
  return target
}

function archiveFailure(error: ModelArchiveError): AppError {
  switch (error.code) {
    case 'PATH_UNSAFE':
    case 'DUPLICATE_ENTRY':
    case 'UNSUPPORTED_EXTENSION':
      return new AppError('MODEL_REFERENCE_INVALID', {
        ...(error.entry === null ? {} : { reference: error.entry })
      })
    default:
      return new AppError('MODEL_QC_FAILED', { blockers: [error.message] })
  }
}

function asImportError(error: unknown): unknown {
  return error instanceof ModelArchiveError ? archiveFailure(error) : error
}

/**
 * 解压只写普通文件到按构建隔离的目录；条目数、单文件与总大小在写盘时按同一套限制再核对。
 * 任一写入失败都会删除整个暂存目录，失败导入不留下可被后续流程误读的内容。
 */
function extractStagedFiles(
  root: string,
  files: readonly ModelArchiveFile[],
  limits: ModelArchiveLimits
): void {
  if (files.length > limits.maxEntries) {
    throw new ModelArchiveError('TOO_MANY_ENTRIES', null, 'archive has too many entries')
  }
  mkdirSync(root, { recursive: true, mode: 0o700 })
  let totalBytes = 0
  try {
    for (const file of files) {
      if (file.bytes.byteLength > limits.maxEntryBytes) {
        throw new ModelArchiveError('ENTRY_TOO_LARGE', file.relativePath, 'archive entry is too large')
      }
      totalBytes += file.bytes.byteLength
      if (totalBytes > limits.maxTotalBytes) {
        throw new ModelArchiveError(
          'TOTAL_TOO_LARGE',
          file.relativePath,
          'archive expands beyond the total limit'
        )
      }
      const target = stagedPath(root, normalizeModelPath(file.relativePath))
      mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
      writeFileSync(target, file.bytes, { mode: 0o600 })
    }
  } catch (error) {
    rmSync(root, { recursive: true, force: true })
    throw error
  }
}

function manifestFiles(files: readonly ModelArchiveFile[]): ModelImportFileEntry[] {
  return files
    .map((file) => ({
      path: file.relativePath,
      size: file.bytes.byteLength,
      sha256: sha256Hex(file.bytes)
    }))
    .sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))
}

function importValidationEvidence(validation: ModelValidation, entry: string): ModelImportValidationEvidence {
  return {
    schemaVersion: MODEL_IMPORT_VALIDATION_SCHEMA_VERSION,
    entry,
    mocVersion: validation.mocVersion,
    capabilities: validation.capabilities,
    parameters: validation.parameters,
    requiredParameters: validation.requiredParameters,
    warnings: validation.warnings
  }
}

/**
 * 外部模型包导入在请求内同步完成：ZIP 读取与解压都有固定上限，构建写入后即为
 * validation_pending，后续体验验收与交付沿用绑定构建的同一状态机。
 * 构建行要求 job 外键，这里在同一事务写入一条已成功的 live2d.model_import 任务
 * 作为审计锚点；它不进入队列，worker 永远不会认领它。
 */
export class ExternalModelImportService {
  private readonly limits: ModelArchiveLimits

  private readonly maxArchiveBytes: number

  constructor(private readonly deps: ExternalModelImportServiceDeps) {
    this.limits = { ...DEFAULT_MODEL_ARCHIVE_LIMITS, ...deps.limits }
    this.maxArchiveBytes = deps.maxArchiveBytes ?? MODEL_IMPORT_MAX_ARCHIVE_BYTES
    mkdirSync(deps.importRoot, { recursive: true, mode: 0o700 })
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
    const importDir = join(this.deps.importRoot, buildId)

    let files: ModelArchiveFile[]
    try {
      files = readZipArchive(bytes, this.limits)
    } catch (error) {
      throw asImportError(error)
    }
    if (files.length === 0) {
      throw new AppError('MODEL_ENTRY_NOT_FOUND', {})
    }

    try {
      extractStagedFiles(importDir, files, this.limits)
      const validation = validateModelBundle(files, {})
      const invalid = modelBundleError(validation)
      if (invalid !== null) throw invalid
      if (validation.entry === null) throw new AppError('MODEL_ENTRY_NOT_FOUND', {})

      const entry = validation.entry
      const manifest: ModelImportManifest = {
        schemaVersion: MODEL_IMPORT_SCHEMA_VERSION,
        sourceKind: MODEL_IMPORT_SOURCE_KIND,
        live2dProjectVersionId: projectVersionId,
        archiveSha256,
        entry,
        files: manifestFiles(files),
        cubismCoreVersion: MODEL_CUBISM_CORE_VERSION,
        runtimeVersion: MODEL_RUNTIME_VERSION,
        validation: importValidationEvidence(validation, entry)
      }
      const inputHash = hashCanonical(manifest)
      const stored = this.deps.bundles.put(bytes)
      const contentDigest = hashCanonical({
        entry,
        files: manifest.files.map((file) => ({ path: file.path, sha256: file.sha256 }))
      })
      const preparationHash = this.preparationDocumentHash(projectVersionId)
      const now = this.deps.clock.now()

      withEvents(this.deps.db, this.deps.events, (events) => {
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
        const existingBundle = this.deps.db
          .prepare('select id from model_bundles where sha256 = ?')
          .get(stored.sha256) as { id: string } | undefined
        const bundleId = existingBundle?.id ?? newId('modelBundle')
        if (existingBundle === undefined) {
          this.deps.db
            .prepare(
              `insert into model_bundles (id, sha256, byte_size, storage_key, entry, created_at)
               values (?, ?, ?, ?, ?, ?)`
            )
            .run(bundleId, stored.sha256, stored.byteSize, stored.storageKey, entry, now)
        }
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
            buildId,
            projectVersionId,
            preparationHash,
            JSON.stringify(manifest),
            inputHash,
            inputHash,
            EXTERNAL_IMPORT_BINDER_VERSION,
            JSON.stringify(buildValidationSummary(validation)),
            jobId,
            now,
            now
          )
        this.deps.db
          .prepare(
            `insert into model_artifacts
             (id, model_build_id, bundle_id, entry, content_digest, moc_version,
              cubism_core_version, runtime_version, capabilities_json, handed_off_at, handoff_target)
             values (?, ?, ?, ?, ?, ?, ?, ?, ?, null, null)`
          )
          .run(
            artifactId,
            buildId,
            bundleId,
            entry,
            contentDigest,
            validation.mocVersion,
            MODEL_CUBISM_CORE_VERSION,
            MODEL_RUNTIME_VERSION,
            JSON.stringify(validation.capabilities)
          )
        this.deps.audit.append({
          actor: { kind: 'local-user' },
          action: 'model_build.imported',
          targetType: 'model_build',
          targetId: buildId,
          outcome: 'success',
          requestId: ids.requestId,
          traceId: ids.traceId,
          metadata: {
            live2dProjectVersionId: projectVersionId,
            sourceKind: MODEL_IMPORT_SOURCE_KIND,
            status: 'validation_pending',
            jobId,
            artifactId,
            entry,
            mocVersion: validation.mocVersion,
            archiveSha256,
            bundleSha256: stored.sha256,
            fileCount: files.length
          }
        })
        events.append({
          type: 'live2d.model_build.created',
          scopeKind: 'project',
          scopeId: version.live2d_project_id,
          payload: {
            buildId,
            live2dProjectId: version.live2d_project_id,
            versionId: projectVersionId,
            sourceKind: MODEL_IMPORT_SOURCE_KIND,
            status: 'validation_pending',
            jobId,
            inputHash,
            archiveSha256,
            entry
          },
          requestId: ids.requestId,
          traceId: ids.traceId
        })
        events.append({
          type: 'live2d.model_build.validation_pending',
          scopeKind: 'project',
          scopeId: version.live2d_project_id,
          payload: {
            buildId,
            live2dProjectId: version.live2d_project_id,
            versionId: projectVersionId,
            jobId,
            status: 'validation_pending',
            artifactId,
            entry,
            mocVersion: validation.mocVersion,
            bundleSha256: stored.sha256
          },
          requestId: ids.requestId,
          traceId: ids.traceId
        })
      })
      return { buildId, artifactId, jobId }
    } catch (error) {
      rmSync(importDir, { recursive: true, force: true })
      throw asImportError(error)
    }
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
