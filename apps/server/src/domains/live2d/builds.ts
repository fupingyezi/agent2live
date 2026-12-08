import type Database from 'better-sqlite3'
import {
  hashCanonical,
  isId,
  newId,
  type Live2DProjectVersionDto,
  type Live2DStage,
  type ModelBuildDto
} from '@agent2live/contracts'
import { AppError } from '../../platform/errors'
import type { EventStore } from '../../platform/events/store'
import type { AuditService } from '../../platform/services/audit'
import type { Clock } from '../../platform/services/clock'
import { withEvents } from '../../platform/services/events-buffer'
import type { RequestIds } from '../../platform/services/request-ids'
import type { BinderEvidence, BinderResult } from './rig/binder'
import { buildZipArchive } from './rig/model-archive'
import type { ModelBundleStore } from './rig/model-bundle-store'
import {
  LIVE2D_STANDARD_PARAMETERS,
  MODEL_CUBISM_CORE_VERSION,
  MODEL_RUNTIME_VERSION,
  missingParameterIds,
  modelBundleError,
  requiredParameterIds,
  validateModelBundle,
  type ModelValidation
} from './rig/validation'
import { parseDocumentState, type DocumentRow } from './projects'

const HASH_PATTERN = /^[0-9a-f]{64}$/

const BUILD_INPUT_SCHEMA_VERSION = 'live2d-build-input/1'

const BUILD_VALIDATION_SCHEMA = 'live2d-build-validation/1'

const BUILD_FAILURE_SCHEMA = 'live2d-build-failure/1'

const STAGE_VALIDATION_SCHEMA = 'live2d-stage-validation/1'

const BINDER_SOURCE_KIND = 'binder'

const STAGE_REQUIRED_PROBES: readonly string[] = ['idle']

/** 完成交付只推进构建与版本状态；阶段验收证据仍按构建保存，暂不作为前置条件。 */
const REQUIRE_STAGE_VALIDATION_ON_HANDOFF = false

interface BuildRow {
  id: string
  live2d_project_version_id: string
  source_kind: 'binder' | 'external_import'
  binding_ready_psd_asset_id: string | null
  preparation_document_hash: string
  layer_state_json: string
  rig_state_json: string
  canvas_transform_json: string
  input_manifest_json: string
  input_hash: string
  binder_version: string
  status: ModelBuildDto['status']
  stage_validation_json: string
  job_id: string
  row_version: number
  created_at: number
  finished_at: number | null
}

interface VersionSourceRow {
  id: string
  live2d_project_id: string
  source_art_version_id: string
}

interface HandoffVersionRow extends VersionSourceRow {
  parent_version_id: string | null
  source_art_version_number: number
  version_number: number
  stage: Live2DStage
  created_at: number
  updated_at: number
  row_version: number
}

interface ArtifactCapabilityRow {
  capabilities_json: string
}

export interface FreezeModelBuildInput {
  /** 调用方预分配的构建标识让快照与任务引用同一行；省略时由冻结生成。 */
  buildId?: string
  bindingReadyPsdAssetId: string
  canvasTransform: Record<string, unknown>
  binderVersion: string
  jobId: string
}

export interface Live2DBuildServiceDeps {
  db: Database.Database
  clock: Clock
  audit: AuditService
  events: EventStore
  /** PSD 资产来源校验；缺省只检查 assets 表，后续阶段可替换为 PSD 资产表。 */
  validatePsdAsset?: (assetId: string) => void
  /** 产物归档存储；只有完成构建需要，冻结与读取不依赖它。 */
  bundles?: ModelBundleStore
}

export interface ModelBuildFailureEvidence {
  phases?: readonly BinderEvidence['phases'][number][]
  partialFiles?: readonly BinderEvidence['partialFiles'][number][]
  processExited?: boolean
  binderVersion?: string | null
  durationMs?: number
}

export interface ModelBuildFailure {
  status: 'failed' | 'unknown_outcome'
  code: string
  details?: Record<string, unknown>
  evidence?: ModelBuildFailureEvidence
}

export interface RecordStageValidationInput {
  modelLoaded: boolean
  idlePassed: boolean
  probes: Record<string, unknown>
  /** 运行时读到的参数集合；省略时交付门禁会因缺少必需参数而拒绝。 */
  parameterIds?: string[]
}

/** 验收证据在阶段证据之上保留静态摘要，构建警告与入口信息不会因页面验收而丢失。 */
const STATIC_VALIDATION_KEY = 'staticValidation'

const BUILD_COLUMNS = `id, live2d_project_version_id, source_kind, binding_ready_psd_asset_id,
  preparation_document_hash, layer_state_json, rig_state_json, canvas_transform_json,
  input_manifest_json, input_hash, binder_version, status, stage_validation_json, job_id,
  row_version, created_at, finished_at`

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function parseJsonObject(json: string, reason: string): Record<string, unknown> {
  let value: unknown
  try {
    value = JSON.parse(json)
  } catch {
    throw new AppError('SYS_INTERNAL', { reason })
  }
  if (!isPlainObject(value)) throw new AppError('SYS_INTERNAL', { reason })
  return value
}

function toBuildDto(row: BuildRow): ModelBuildDto {
  return {
    id: row.id,
    live2dProjectVersionId: row.live2d_project_version_id,
    sourceKind: row.source_kind,
    bindingReadyPsdAssetId: row.binding_ready_psd_asset_id,
    preparationDocumentHash: row.preparation_document_hash,
    layerState: parseJsonObject(row.layer_state_json, 'build layer state is not an object'),
    rigState: parseJsonObject(row.rig_state_json, 'build rig state is not an object'),
    canvasTransform: parseJsonObject(row.canvas_transform_json, 'build canvas transform is not an object'),
    inputManifest: parseJsonObject(row.input_manifest_json, 'build input manifest is not an object'),
    inputHash: row.input_hash,
    binderVersion: row.binder_version,
    status: row.status,
    stageValidation: parseJsonObject(row.stage_validation_json, 'build validation is not an object'),
    jobId: row.job_id,
    rowVersion: row.row_version,
    createdAt: row.created_at,
    finishedAt: row.finished_at
  }
}

function probePassed(value: unknown): boolean {
  if (typeof value === 'boolean') return value
  return isPlainObject(value) && value['passed'] === true
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((entry): entry is string => typeof entry === 'string')
}

/**
 * 参数证据优先取阶段输入的显式列表；探针对象里的同名数组作为兼容路径，
 * 让旧客户端或只上报探针的对象仍能通过同一门禁。
 */
function stageParameterIds(evidence: Record<string, unknown>, probes: Record<string, unknown>): string[] {
  const direct = stringList(evidence['parameterIds'])
  if (direct.length > 0) return direct
  for (const name of ['parameterIds', 'parameters']) {
    const probe = probes[name]
    if (Array.isArray(probe)) {
      const ids = stringList(probe)
      if (ids.length > 0) return ids
      continue
    }
    if (isPlainObject(probe)) {
      const ids = stringList(probe['parameterIds'])
      if (ids.length > 0) return ids
    }
  }
  return []
}

function staticDeclaredParameters(value: unknown): string[] {
  return isPlainObject(value) ? stringList(value['parameters']) : []
}

function requiredProbeNames(capabilities: unknown, probes: Record<string, unknown>): string[] {
  const required = new Set<string>(STAGE_REQUIRED_PROBES)
  if (isPlainObject(capabilities)) {
    const motions = capabilities['motions']
    if (Array.isArray(motions) && motions.length > 0) required.add('motion')
    const expressions = capabilities['expressions']
    if (typeof expressions === 'number' && expressions > 0) required.add('expression')
  }
  for (const [name, value] of Object.entries(probes)) {
    if (isPlainObject(value) && value['required'] === true) required.add(name)
  }
  return [...required]
}

export function buildValidationSummary(validation: ModelValidation): Record<string, unknown> {
  return {
    schemaVersion: BUILD_VALIDATION_SCHEMA,
    entry: validation.entry,
    mocVersion: validation.mocVersion,
    capabilities: validation.capabilities,
    parameters: validation.parameters,
    requiredParameters: validation.requiredParameters,
    warnings: validation.warnings
  }
}

function buildFailureSummary(failure: ModelBuildFailure): Record<string, unknown> {
  const evidence = failure.evidence ?? {}
  return {
    schemaVersion: BUILD_FAILURE_SCHEMA,
    code: failure.code,
    failure: failure.details ?? {},
    ...(evidence.phases === undefined ? {} : { phases: evidence.phases }),
    ...(evidence.partialFiles === undefined ? {} : { partialFiles: evidence.partialFiles }),
    ...(evidence.processExited === undefined ? {} : { processExited: evidence.processExited }),
    ...(evidence.binderVersion === undefined ? {} : { binderVersion: evidence.binderVersion }),
    ...(evidence.durationMs === undefined ? {} : { durationMs: evidence.durationMs })
  }
}

/** 构建只冻结输入，不触发 Binder 也不创建产物；冻结后文档继续编辑不影响已建构建。 */
export class Live2DBuildService {
  constructor(private readonly deps: Live2DBuildServiceDeps) {}

  /** 冻结只写不可变快照；调用方必须先创建 job，构建流程不在此处产生副作用队列。 */
  freeze(projectVersionId: string, input: FreezeModelBuildInput, ids: RequestIds): ModelBuildDto {
    const version = this.requireVersionSource(projectVersionId)
    this.requireJob(input.jobId)
    this.requirePsdAsset(input.bindingReadyPsdAssetId)
    if (!isPlainObject(input.canvasTransform)) {
      throw new AppError('REQUEST_INVALID', { reason: 'canvas transform must be a plain object' })
    }
    if (
      typeof input.binderVersion !== 'string' ||
      input.binderVersion.length < 1 ||
      input.binderVersion.length > 100
    ) {
      throw new AppError('REQUEST_INVALID', { reason: 'binder version must be 1..100 characters' })
    }
    if (input.buildId !== undefined && !isId('modelBuild', input.buildId)) {
      throw new AppError('REQUEST_INVALID', { reason: 'build id is invalid' })
    }
    const documents = this.requireVersionDocuments(projectVersionId)
    const layerState = parseDocumentState(documents.layers.state_json)
    if (
      typeof layerState.bindingReadyPsdAssetId === 'string' &&
      layerState.bindingReadyPsdAssetId !== input.bindingReadyPsdAssetId
    ) {
      throw new AppError('REQUEST_INVALID', {
        reason: 'binding-ready PSD does not match layer document'
      })
    }
    const layerHash = documents.layers.content_hash
    const rigState = parseDocumentState(documents.rig.state_json)
    const rigLayerHash = rigState.sourceLayerContentHash
    if (rigState.needsRebind === true || rigLayerHash !== layerHash) {
      if (typeof rigLayerHash === 'string' && HASH_PATTERN.test(rigLayerHash)) {
        throw new AppError('LIVE2D_RIG_REBIND_REQUIRED', {
          projectVersionId,
          layerContentHash: layerHash,
          rigLayerContentHash: rigLayerHash
        })
      }
      throw new AppError('REQUEST_INVALID', { reason: 'rig document has no layer binding' })
    }

    const manifest = {
      schemaVersion: BUILD_INPUT_SCHEMA_VERSION,
      sourceKind: BINDER_SOURCE_KIND,
      live2dProjectVersionId: projectVersionId,
      sourceArtVersionId: version.source_art_version_id,
      preparationDocumentHash: documents.preparation.content_hash,
      layerContentHash: layerHash,
      rigContentHash: documents.rig.content_hash,
      bindingReadyPsdAssetId: input.bindingReadyPsdAssetId,
      canvasTransform: input.canvasTransform,
      binderVersion: input.binderVersion,
      jobId: input.jobId
    }
    const inputHash = hashCanonical(manifest)
    const buildId = input.buildId ?? newId('modelBuild')
    const now = this.deps.clock.now()

    return withEvents(this.deps.db, this.deps.events, (events) => {
      this.deps.db
        .prepare(
          `insert into model_builds
           (id, live2d_project_version_id, source_kind, binding_ready_psd_asset_id,
            preparation_document_hash, layer_state_json, rig_state_json, canvas_transform_json,
            input_manifest_json, input_hash, binder_version, status, stage_validation_json, job_id,
            row_version, created_at, finished_at)
           values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', '{}', ?, 1, ?, null)`
        )
        .run(
          buildId,
          projectVersionId,
          BINDER_SOURCE_KIND,
          input.bindingReadyPsdAssetId,
          documents.preparation.content_hash,
          documents.layers.state_json,
          documents.rig.state_json,
          JSON.stringify(input.canvasTransform),
          JSON.stringify(manifest),
          inputHash,
          input.binderVersion,
          input.jobId,
          now
        )
      this.deps.audit.append({
        actor: { kind: 'local-user' },
        action: 'model_build.created',
        targetType: 'model_build',
        targetId: buildId,
        outcome: 'success',
        requestId: ids.requestId,
        traceId: ids.traceId,
        metadata: {
          live2dProjectVersionId: projectVersionId,
          sourceKind: BINDER_SOURCE_KIND,
          status: 'queued',
          jobId: input.jobId,
          binderVersion: input.binderVersion,
          inputHash,
          preparationDocumentHash: documents.preparation.content_hash,
          layerContentHash: layerHash,
          rigContentHash: documents.rig.content_hash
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
          sourceKind: BINDER_SOURCE_KIND,
          status: 'queued',
          jobId: input.jobId,
          inputHash,
          preparationDocumentHash: documents.preparation.content_hash,
          layerContentHash: layerHash,
          rigContentHash: documents.rig.content_hash
        },
        requestId: ids.requestId,
        traceId: ids.traceId
      })
      return this.get(buildId)
    })
  }

  get(buildId: string): ModelBuildDto {
    return toBuildDto(this.requireBuildRow(buildId))
  }

  list(projectVersionId: string): ModelBuildDto[] {
    this.requireVersionSource(projectVersionId)
    const rows = this.deps.db
      .prepare(
        `select ${BUILD_COLUMNS} from model_builds
         where live2d_project_version_id = ?
         order by created_at desc, id desc`
      )
      .all(projectVersionId) as BuildRow[]
    return rows.map(toBuildDto)
  }

  /** 任务开始执行时把冻结快照推进到 running；重复进入已运行状态按当前行返回。 */
  markRunning(buildId: string, ids: RequestIds): ModelBuildDto {
    return withEvents(this.deps.db, this.deps.events, (events) => {
      const row = this.requireBuildRow(buildId)
      if (row.status === 'running') return toBuildDto(row)
      if (row.status !== 'queued') {
        throw new AppError('REQUEST_INVALID', { reason: `build cannot start from ${row.status}` })
      }
      const version = this.requireVersionSource(row.live2d_project_version_id)
      const now = this.deps.clock.now()
      const changed = this.deps.db
        .prepare(
          `update model_builds
           set status = 'running', row_version = row_version + 1
           where id = ? and status = 'queued' and row_version = ?`
        )
        .run(buildId, row.row_version)
      if (changed.changes !== 1) {
        throw new AppError('ROW_VERSION_CONFLICT', { expected: row.row_version })
      }
      this.deps.audit.append({
        actor: { kind: 'system', component: 'live2d-binder' },
        action: 'model_build.started',
        targetType: 'model_build',
        targetId: buildId,
        outcome: 'success',
        requestId: ids.requestId,
        traceId: ids.traceId,
        metadata: { jobId: row.job_id, live2dProjectVersionId: row.live2d_project_version_id }
      })
      events.append({
        type: 'live2d.model_build.started',
        scopeKind: 'project',
        scopeId: version.live2d_project_id,
        payload: {
          buildId,
          live2dProjectId: version.live2d_project_id,
          versionId: row.live2d_project_version_id,
          jobId: row.job_id,
          status: 'running'
        },
        requestId: ids.requestId,
        traceId: ids.traceId
      })
      return this.get(buildId)
    })
  }

  /**
   * Binder 失败只收敛构建状态：证据留在构建行，运行目录保持原样供排查；
   * 超时等无法确认外部副作用的失败记为 unknown_outcome。
   */
  fail(buildId: string, failure: ModelBuildFailure, ids: RequestIds): ModelBuildDto {
    return withEvents(this.deps.db, this.deps.events, (events) => {
      const row = this.requireBuildRow(buildId)
      if (row.status !== 'queued' && row.status !== 'running') return toBuildDto(row)
      const version = this.requireVersionSource(row.live2d_project_version_id)
      const now = this.deps.clock.now()
      const changed = this.deps.db
        .prepare(
          `update model_builds
           set status = ?, stage_validation_json = ?, finished_at = ?, row_version = row_version + 1
           where id = ? and status in ('queued','running') and row_version = ?`
        )
        .run(failure.status, JSON.stringify(buildFailureSummary(failure)), now, buildId, row.row_version)
      if (changed.changes !== 1) {
        throw new AppError('ROW_VERSION_CONFLICT', { expected: row.row_version })
      }
      this.deps.audit.append({
        actor: { kind: 'system', component: 'live2d-binder' },
        action: 'model_build.failed',
        targetType: 'model_build',
        targetId: buildId,
        outcome: 'failed',
        requestId: ids.requestId,
        traceId: ids.traceId,
        metadata: {
          jobId: row.job_id,
          live2dProjectVersionId: row.live2d_project_version_id,
          status: failure.status,
          errorCode: failure.code
        }
      })
      events.append({
        type:
          failure.status === 'unknown_outcome'
            ? 'live2d.model_build.unknown_outcome'
            : 'live2d.model_build.failed',
        scopeKind: 'project',
        scopeId: version.live2d_project_id,
        payload: {
          buildId,
          live2dProjectId: version.live2d_project_id,
          versionId: row.live2d_project_version_id,
          jobId: row.job_id,
          status: failure.status,
          errorCode: failure.code
        },
        requestId: ids.requestId,
        traceId: ids.traceId
      })
      return this.get(buildId)
    })
  }

  /**
   * 归档前先做静态文件族校验；归档、bundle 行与唯一 artifact 在同一事务写入。
   * Binder 成功只进入 validation_pending，页面验收由后续证据决定。
   */
  complete(buildId: string, result: BinderResult, ids: RequestIds): ModelBuildDto {
    const row = this.requireBuildRow(buildId)
    if (row.status !== 'queued' && row.status !== 'running') {
      throw new AppError('REQUEST_INVALID', { reason: `build cannot complete from ${row.status}` })
    }
    const validation = validateModelBundle(
      result.files,
      parseJsonObject(row.rig_state_json, 'build rig state is not an object')
    )
    const invalid = modelBundleError(validation)
    if (invalid !== null) throw invalid
    if (validation.entry === null) {
      throw new AppError('MODEL_ENTRY_NOT_FOUND', {})
    }
    const bundles = this.deps.bundles
    if (bundles === undefined) {
      throw new AppError('SYS_INTERNAL', { reason: 'model bundle storage is not configured' })
    }
    const entry = validation.entry
    const archive = buildZipArchive(result.files)
    const stored = bundles.put(archive)
    const contentDigest = hashCanonical({
      entry,
      files: [...result.files]
        .map((file) => ({ path: file.relativePath, sha256: file.sha256 }))
        .sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))
    })
    const version = this.requireVersionSource(row.live2d_project_version_id)
    const now = this.deps.clock.now()

    return withEvents(this.deps.db, this.deps.events, (events) => {
      const existing = this.deps.db
        .prepare('select id from model_artifacts where model_build_id = ?')
        .get(buildId) as { id: string } | undefined
      if (existing) return this.get(buildId)

      let bundleId = (
        this.deps.db.prepare('select id from model_bundles where sha256 = ?').get(stored.sha256) as
          | { id: string }
          | undefined
      )?.id
      if (bundleId === undefined) {
        bundleId = newId('modelBundle')
        this.deps.db
          .prepare(
            `insert into model_bundles (id, sha256, byte_size, storage_key, entry, created_at)
             values (?, ?, ?, ?, ?, ?)`
          )
          .run(bundleId, stored.sha256, stored.byteSize, stored.storageKey, entry, now)
      }
      const artifactId = newId('modelArtifact')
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
      const changed = this.deps.db
        .prepare(
          `update model_builds
           set status = 'validation_pending', stage_validation_json = ?, finished_at = ?,
             row_version = row_version + 1
           where id = ? and status in ('queued','running') and row_version = ?`
        )
        .run(JSON.stringify(buildValidationSummary(validation)), now, buildId, row.row_version)
      if (changed.changes !== 1) {
        throw new AppError('ROW_VERSION_CONFLICT', { expected: row.row_version })
      }
      this.deps.audit.append({
        actor: { kind: 'system', component: 'live2d-binder' },
        action: 'model_build.validation_pending',
        targetType: 'model_build',
        targetId: buildId,
        outcome: 'success',
        requestId: ids.requestId,
        traceId: ids.traceId,
        metadata: {
          jobId: row.job_id,
          live2dProjectVersionId: row.live2d_project_version_id,
          artifactId,
          entry,
          mocVersion: validation.mocVersion,
          bundleSha256: stored.sha256,
          warningCount: validation.warnings.length
        }
      })
      events.append({
        type: 'live2d.model_build.validation_pending',
        scopeKind: 'project',
        scopeId: version.live2d_project_id,
        payload: {
          buildId,
          live2dProjectId: version.live2d_project_id,
          versionId: row.live2d_project_version_id,
          jobId: row.job_id,
          status: 'validation_pending',
          artifactId,
          entry,
          mocVersion: validation.mocVersion,
          bundleSha256: stored.sha256
        },
        requestId: ids.requestId,
        traceId: ids.traceId
      })
      return this.get(buildId)
    })
  }

  /** 页面验收证据原样保存；构建状态保持不变，后续验收以最新证据和行版本为准。 */
  recordStageValidation(
    buildId: string,
    input: RecordStageValidationInput,
    expectedBuildRowVersion: number,
    ids: RequestIds
  ): ModelBuildDto {
    return withEvents(this.deps.db, this.deps.events, (events) => {
      const row = this.requireBuildRow(buildId)
      if (row.row_version !== expectedBuildRowVersion) {
        throw new AppError('ROW_VERSION_CONFLICT', {
          expected: expectedBuildRowVersion,
          actual: row.row_version
        })
      }
      if (row.status !== 'validation_pending') {
        throw new AppError('REQUEST_INVALID', {
          reason: `build is not awaiting stage validation: ${row.status}`
        })
      }
      const version = this.requireVersionSource(row.live2d_project_version_id)
      const now = this.deps.clock.now()
      const existing = parseJsonObject(row.stage_validation_json, 'build validation is not an object')
      const staticValidation =
        existing['schemaVersion'] === BUILD_VALIDATION_SCHEMA
          ? existing
          : isPlainObject(existing[STATIC_VALIDATION_KEY])
            ? existing[STATIC_VALIDATION_KEY]
            : null
      const evidence = {
        schemaVersion: STAGE_VALIDATION_SCHEMA,
        modelLoaded: input.modelLoaded,
        idlePassed: input.idlePassed,
        probes: input.probes,
        parameterIds: input.parameterIds ?? [],
        ...(staticValidation === null ? {} : { [STATIC_VALIDATION_KEY]: staticValidation }),
        recordedAt: now
      }
      const changed = this.deps.db
        .prepare(
          `update model_builds
           set stage_validation_json = ?, row_version = row_version + 1
           where id = ? and row_version = ? and status = 'validation_pending'`
        )
        .run(JSON.stringify(evidence), buildId, expectedBuildRowVersion)
      if (changed.changes !== 1) {
        throw new AppError('ROW_VERSION_CONFLICT', { expected: expectedBuildRowVersion })
      }
      this.deps.audit.append({
        actor: { kind: 'local-user' },
        action: 'model_build.stage_validated',
        targetType: 'model_build',
        targetId: buildId,
        outcome: 'success',
        requestId: ids.requestId,
        traceId: ids.traceId,
        metadata: {
          live2dProjectVersionId: row.live2d_project_version_id,
          modelLoaded: input.modelLoaded,
          idlePassed: input.idlePassed,
          probeCount: Object.keys(input.probes).length,
          parameterCount: evidence.parameterIds.length
        }
      })
      events.append({
        type: 'live2d.model_build.stage_validated',
        scopeKind: 'project',
        scopeId: version.live2d_project_id,
        payload: {
          buildId,
          live2dProjectId: version.live2d_project_id,
          versionId: row.live2d_project_version_id,
          jobId: row.job_id,
          modelLoaded: input.modelLoaded,
          idlePassed: input.idlePassed
        },
        requestId: ids.requestId,
        traceId: ids.traceId
      })
      return this.get(buildId)
    })
  }

  /**
   * 交付资格只由同一版本的通过证据决定：构建必须仍在等待验收、必需探针通过，
   * 且当前三份文档的 hash 与冻结输入一致才推进到 handoff_ready。
   */
  markHandoffReady(
    projectVersionId: string,
    buildId: string,
    expectedBuildRowVersion: number,
    ids: RequestIds
  ): Live2DProjectVersionDto {
    const version = this.requireHandoffVersionRow(projectVersionId)
    if (version.stage === 'handed_off') {
      throw new AppError('REQUEST_INVALID', { reason: 'version has already been handed off' })
    }
    const row = this.requireBuildRow(buildId)
    if (row.live2d_project_version_id !== projectVersionId) {
      throw new AppError('RESOURCE_NOT_FOUND', { resource: 'modelBuild' })
    }
    // 外部导入不经过 PSD/绑定文档，可以从任意未交付阶段直接进入交付就绪。
    if (
      row.source_kind !== 'external_import' &&
      version.stage !== 'psd' &&
      version.stage !== 'rig' &&
      version.stage !== 'handoff_ready'
    ) {
      throw new AppError('REQUEST_INVALID', {
        reason: `version stage does not allow handoff: ${version.stage}`
      })
    }
    if (row.row_version !== expectedBuildRowVersion) {
      throw new AppError('ROW_VERSION_CONFLICT', {
        expected: expectedBuildRowVersion,
        actual: row.row_version
      })
    }
    if (row.status !== 'validation_pending') {
      throw new AppError('REQUEST_INVALID', {
        reason: `build is not awaiting handoff: ${row.status}`
      })
    }
    if (REQUIRE_STAGE_VALIDATION_ON_HANDOFF) {
      const evidence = parseJsonObject(row.stage_validation_json, 'build validation is not an object')
      if (
        evidence['schemaVersion'] !== STAGE_VALIDATION_SCHEMA ||
        evidence['modelLoaded'] !== true ||
        evidence['idlePassed'] !== true
      ) {
        throw new AppError('REQUEST_INVALID', { reason: 'stage validation evidence is missing' })
      }
      const probes = isPlainObject(evidence['probes']) ? evidence['probes'] : {}
      const artifact = this.deps.db
        .prepare('select capabilities_json from model_artifacts where model_build_id = ?')
        .get(buildId) as ArtifactCapabilityRow | undefined
      const capabilities =
        artifact === undefined
          ? {}
          : parseJsonObject(artifact.capabilities_json, 'artifact capabilities are malformed')
      for (const probe of requiredProbeNames(capabilities, probes)) {
        if (!probePassed(probes[probe])) {
          throw new AppError('REQUEST_INVALID', { reason: `required probe did not pass: ${probe}` })
        }
      }
      const staticValidation = isPlainObject(evidence[STATIC_VALIDATION_KEY])
        ? evidence[STATIC_VALIDATION_KEY]
        : null
      const requiredParameters = new Set<string>(LIVE2D_STANDARD_PARAMETERS)
      if (row.source_kind === 'binder') {
        for (const parameter of requiredParameterIds(
          parseJsonObject(row.rig_state_json, 'build rig state is not an object')
        )) {
          requiredParameters.add(parameter)
        }
      }
      for (const parameter of staticDeclaredParameters(staticValidation)) {
        requiredParameters.add(parameter)
      }
      const missing = missingParameterIds([...requiredParameters], stageParameterIds(evidence, probes))
      if (missing.length > 0) {
        throw new AppError('REQUEST_INVALID', {
          reason: `stage validation is missing required parameters: ${missing.slice(0, 5).join(', ')}`.slice(
            0,
            200
          )
        })
      }
    }
    if (this.computeCurrentInputHash(projectVersionId, row) !== row.input_hash) {
      throw new AppError('REQUEST_INVALID', { reason: 'build inputs changed since snapshot' })
    }

    return withEvents(this.deps.db, this.deps.events, (events) => {
      const now = this.deps.clock.now()
      const changed = this.deps.db
        .prepare(
          `update model_builds
           set status = 'handoff_ready', row_version = row_version + 1
           where id = ? and row_version = ? and status = 'validation_pending'`
        )
        .run(buildId, expectedBuildRowVersion)
      if (changed.changes !== 1) {
        throw new AppError('ROW_VERSION_CONFLICT', { expected: expectedBuildRowVersion })
      }
      if (version.stage !== 'handoff_ready') {
        const versionChanged = this.deps.db
          .prepare(
            `update live2d_project_versions
             set stage = 'handoff_ready', updated_at = ?, row_version = row_version + 1
             where id = ? and row_version = ?`
          )
          .run(now, projectVersionId, version.row_version)
        if (versionChanged.changes !== 1) {
          throw new AppError('ROW_VERSION_CONFLICT', { expected: version.row_version })
        }
      }
      this.deps.audit.append({
        actor: { kind: 'local-user' },
        action: 'model_build.handoff_ready',
        targetType: 'model_build',
        targetId: buildId,
        outcome: 'success',
        requestId: ids.requestId,
        traceId: ids.traceId,
        metadata: {
          live2dProjectVersionId: projectVersionId,
          jobId: row.job_id,
          inputHash: row.input_hash
        }
      })
      events.append({
        type: 'live2d.model_build.handoff_ready',
        scopeKind: 'project',
        scopeId: version.live2d_project_id,
        payload: {
          buildId,
          live2dProjectId: version.live2d_project_id,
          versionId: projectVersionId,
          jobId: row.job_id,
          status: 'handoff_ready',
          inputHash: row.input_hash
        },
        requestId: ids.requestId,
        traceId: ids.traceId
      })
      events.append({
        type: 'live2d.stage.changed',
        scopeKind: 'project',
        scopeId: version.live2d_project_id,
        payload: {
          live2dProjectId: version.live2d_project_id,
          versionId: projectVersionId,
          fromStage: version.stage,
          toStage: 'handoff_ready'
        },
        requestId: ids.requestId,
        traceId: ids.traceId
      })
      return this.getHandoffVersion(projectVersionId)
    })
  }

  private requireBuildRow(buildId: string): BuildRow {
    if (!isId('modelBuild', buildId)) {
      throw new AppError('RESOURCE_NOT_FOUND', { resource: 'modelBuild' })
    }
    const row = this.deps.db
      .prepare(`select ${BUILD_COLUMNS} from model_builds where id = ?`)
      .get(buildId) as BuildRow | undefined
    if (!row) throw new AppError('RESOURCE_NOT_FOUND', { resource: 'modelBuild' })
    return row
  }

  private requireVersionSource(projectVersionId: string): VersionSourceRow {
    if (!isId('live2dProjectVersion', projectVersionId)) {
      throw new AppError('RESOURCE_NOT_FOUND', { resource: 'live2dProjectVersion' })
    }
    const row = this.deps.db
      .prepare(
        'select id, live2d_project_id, source_art_version_id from live2d_project_versions where id = ?'
      )
      .get(projectVersionId) as VersionSourceRow | undefined
    if (!row) throw new AppError('RESOURCE_NOT_FOUND', { resource: 'live2dProjectVersion' })
    return row
  }

  private requireHandoffVersionRow(projectVersionId: string): HandoffVersionRow {
    if (!isId('live2dProjectVersion', projectVersionId)) {
      throw new AppError('RESOURCE_NOT_FOUND', { resource: 'live2dProjectVersion' })
    }
    const row = this.deps.db
      .prepare(
        `select v.id, v.live2d_project_id, v.parent_version_id, v.source_art_version_id,
                v.version_number, v.stage, v.created_at, v.updated_at, v.row_version,
                a.version_number as source_art_version_number
         from live2d_project_versions v
         join art_versions a on a.id = v.source_art_version_id
         where v.id = ?`
      )
      .get(projectVersionId) as HandoffVersionRow | undefined
    if (!row) throw new AppError('RESOURCE_NOT_FOUND', { resource: 'live2dProjectVersion' })
    return row
  }

  private getHandoffVersion(projectVersionId: string): Live2DProjectVersionDto {
    const row = this.requireHandoffVersionRow(projectVersionId)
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

  private computeCurrentInputHash(projectVersionId: string, row: BuildRow): string {
    if (row.source_kind === 'external_import') {
      // 外部导入不跟随文档编辑；冻结清单本身就是唯一输入，重新规范化可复核快照未被篡改。
      return hashCanonical(parseJsonObject(row.input_manifest_json, 'build input manifest is not an object'))
    }
    const version = this.requireVersionSource(projectVersionId)
    const documents = this.requireVersionDocuments(projectVersionId)
    return hashCanonical({
      schemaVersion: BUILD_INPUT_SCHEMA_VERSION,
      sourceKind: BINDER_SOURCE_KIND,
      live2dProjectVersionId: projectVersionId,
      sourceArtVersionId: version.source_art_version_id,
      preparationDocumentHash: documents.preparation.content_hash,
      layerContentHash: documents.layers.content_hash,
      rigContentHash: documents.rig.content_hash,
      bindingReadyPsdAssetId: row.binding_ready_psd_asset_id,
      canvasTransform: parseJsonObject(row.canvas_transform_json, 'build canvas transform is not an object'),
      binderVersion: row.binder_version,
      jobId: row.job_id
    })
  }

  private requireJob(jobId: string): void {
    if (!isId('job', jobId)) throw new AppError('RESOURCE_NOT_FOUND', { resource: 'job' })
    const row = this.deps.db.prepare('select id from jobs where id = ?').get(jobId) as
      | { id: string }
      | undefined
    if (!row) throw new AppError('RESOURCE_NOT_FOUND', { resource: 'job' })
  }

  private requirePsdAsset(assetId: string): void {
    if (!isId('asset', assetId) && !isId('live2dPsdAsset', assetId)) {
      throw new AppError('RESOURCE_NOT_FOUND', { resource: 'asset' })
    }
    const validate = this.deps.validatePsdAsset
    if (validate) {
      validate(assetId)
      return
    }
    const row = this.deps.db.prepare('select id from assets where id = ?').get(assetId) as
      | { id: string }
      | undefined
    if (!row) throw new AppError('RESOURCE_NOT_FOUND', { resource: 'asset' })
  }

  private requireVersionDocuments(projectVersionId: string): {
    preparation: DocumentRow
    layers: DocumentRow
    rig: DocumentRow
  } {
    const rows = this.deps.db
      .prepare('select * from live2d_documents where live2d_project_version_id = ?')
      .all(projectVersionId) as DocumentRow[]
    const byKind = new Map(rows.map((row) => [row.kind, row]))
    const preparation = byKind.get('preparation')
    const layers = byKind.get('layers')
    const rig = byKind.get('rig')
    if (!preparation || !layers || !rig) {
      throw new AppError('RESOURCE_NOT_FOUND', { resource: 'live2dDocument' })
    }
    return { preparation, layers, rig }
  }
}
