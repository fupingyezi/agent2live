import type Database from 'better-sqlite3'
import { hashCanonical, isId, newId, type ModelBuildDto } from '@agent2live/contracts'
import { AppError } from '../errors'
import type { EventStore } from '../events/store'
import type { AuditService } from '../services/audit'
import type { Clock } from '../services/clock'
import { withEvents } from '../services/events-buffer'
import type { RequestIds } from '../services/request-ids'
import { parseDocumentState, type DocumentRow } from './projects'

const HASH_PATTERN = /^[0-9a-f]{64}$/

const BUILD_INPUT_SCHEMA_VERSION = 'live2d-build-input/1'

const BINDER_SOURCE_KIND = 'binder'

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

export interface FreezeModelBuildInput {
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
}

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
    const buildId = newId('modelBuild')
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
    if (!isId('modelBuild', buildId)) {
      throw new AppError('RESOURCE_NOT_FOUND', { resource: 'modelBuild' })
    }
    const row = this.deps.db
      .prepare(`select ${BUILD_COLUMNS} from model_builds where id = ?`)
      .get(buildId) as BuildRow | undefined
    if (!row) throw new AppError('RESOURCE_NOT_FOUND', { resource: 'modelBuild' })
    return toBuildDto(row)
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

  private requireJob(jobId: string): void {
    if (!isId('job', jobId)) throw new AppError('RESOURCE_NOT_FOUND', { resource: 'job' })
    const row = this.deps.db.prepare('select id from jobs where id = ?').get(jobId) as
      | { id: string }
      | undefined
    if (!row) throw new AppError('RESOURCE_NOT_FOUND', { resource: 'job' })
  }

  private requirePsdAsset(assetId: string): void {
    if (!isId('asset', assetId)) throw new AppError('RESOURCE_NOT_FOUND', { resource: 'asset' })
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
