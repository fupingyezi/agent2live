import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import type Database from 'better-sqlite3'
import { isId } from '@agent2live/contracts'
import { AppError } from '../../../platform/errors'
import type { ModelArtifactSource } from './artifacts'
import {
  DEFAULT_MODEL_ARCHIVE_LIMITS,
  ModelArchiveError,
  readZipArchive,
  type ModelArchiveLimits
} from './model-archive'
import { ModelBundleStore } from './model-bundle-store'

export interface ModelPreview {
  modelUrl: string
  entry: string
}

export type { ModelArtifactSource } from './artifacts'

export interface ModelPreviewServiceDeps {
  db: Database.Database
  dataDir: string
  limits?: Partial<ModelArchiveLimits>
}

interface PreviewRow {
  id: string
  source_kind: ModelArtifactSource['kind']
  source_id: string
  status: string | null
  import_status: string | null
  entry: string
  storage_key: string
}

const PREVIEWABLE_STATUSES: ReadonlySet<string> = new Set(['validation_pending', 'handoff_ready'])

const MODEL_URL_HOST = 'models'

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

function containedPath(root: string, relativePath: string): string {
  const target = resolve(root, relativePath)
  const rel = relative(root, target)
  if (rel.length === 0 || rel.startsWith('..') || isAbsolute(rel)) {
    throw new AppError('MODEL_REFERENCE_INVALID', { reference: relativePath })
  }
  return target
}

export function modelUrlFor(buildId: string, entry: string): string {
  const path = [buildId, ...entry.split('/')].map((segment) => encodeURIComponent(segment)).join('/')
  return `agent2live-model://${MODEL_URL_HOST}/${path}`
}

/**
 * 预览只读取已归档的模型包，解压目标是按构建隔离的只读目录；任何越界或超限条目
 * 都在写盘前拒绝，已解压构建直接复用。
 */
export class ModelPreviewService {
  private readonly bundles: ModelBundleStore

  private readonly limits: ModelArchiveLimits

  private readonly extracting = new Map<string, Promise<void>>()

  constructor(private readonly deps: ModelPreviewServiceDeps) {
    this.bundles = new ModelBundleStore(deps.dataDir)
    this.limits = { ...DEFAULT_MODEL_ARCHIVE_LIMITS, ...deps.limits }
  }

  async get(buildId: string): Promise<ModelPreview> {
    return this.getByBuild(buildId)
  }

  async getByBuild(buildId: string): Promise<ModelPreview> {
    if (!isId('modelBuild', buildId)) {
      throw new AppError('RESOURCE_NOT_FOUND', { resource: 'modelBuild' })
    }
    const artifact = this.deps.db
      .prepare('select id from model_artifacts where source_kind = ? and source_id = ?')
      .get('model_build', buildId) as { id: string } | undefined
    if (!artifact) {
      const build = this.deps.db.prepare('select id from model_builds where id = ?').get(buildId) as
        | { id: string }
        | undefined
      if (!build) throw new AppError('RESOURCE_NOT_FOUND', { resource: 'modelBuild' })
      throw new AppError('MODEL_ENTRY_NOT_FOUND', {})
    }
    return this.getByArtifact(artifact.id)
  }

  async getByArtifact(artifactId: string): Promise<ModelPreview> {
    if (!isId('modelArtifact', artifactId)) {
      throw new AppError('RESOURCE_NOT_FOUND', { resource: 'modelArtifact' })
    }
    const row = this.deps.db
      .prepare(
        `select a.id, a.source_kind, a.source_id, b.status, pi.status as import_status,
                a.entry, mb.storage_key
         from model_artifacts a
         left join model_builds b on b.id = a.model_build_id
         left join pet_model_imports pi on pi.id = a.source_id and pi.artifact_id = a.id
         join model_bundles mb on mb.id = a.bundle_id
         where a.id = ?`
      )
      .get(artifactId) as PreviewRow | undefined
    if (!row) {
      throw new AppError('RESOURCE_NOT_FOUND', { resource: 'modelArtifact' })
    }
    if (
      (row.source_kind === 'model_build' && !isId('modelBuild', row.source_id)) ||
      (row.source_kind === 'pet_model_import' && !isId('petModelImport', row.source_id))
    ) {
      throw new AppError('MODEL_REFERENCE_INVALID', { reference: row.source_id })
    }
    if (row.source_kind === 'model_build' && !PREVIEWABLE_STATUSES.has(row.status ?? '')) {
      throw new AppError('REQUEST_INVALID', {
        reason: `build cannot be previewed from ${row.status ?? 'missing'}`
      })
    }
    if (row.source_kind === 'pet_model_import' && row.import_status !== 'validated') {
      throw new AppError('MODEL_ENTRY_NOT_FOUND', {})
    }

    const root = join(this.deps.dataDir, 'live2d-models', row.source_id)
    if (!existsSync(join(root, row.entry))) {
      await this.extractOnce(root, row.storage_key, row.entry)
    }
    return { modelUrl: modelUrlFor(row.source_id, row.entry), entry: row.entry }
  }

  private extractOnce(root: string, storageKey: string, entry: string): Promise<void> {
    const active = this.extracting.get(root)
    if (active !== undefined) return active
    const task = this.extract(storageKey, root, entry).finally(() => {
      this.extracting.delete(root)
    })
    this.extracting.set(root, task)
    return task
  }

  private async extract(storageKey: string, root: string, entry: string): Promise<void> {
    let bundle: Buffer
    try {
      bundle = this.bundles.read(storageKey)
    } catch {
      throw new AppError('MODEL_QC_FAILED', { blockers: ['model bundle storage is unreadable'] })
    }
    let files
    try {
      files = readZipArchive(bundle, this.limits)
    } catch (error) {
      if (error instanceof ModelArchiveError) throw archiveFailure(error)
      throw error
    }
    if (!files.some((file) => file.relativePath === entry)) {
      throw new AppError('MODEL_ENTRY_NOT_FOUND', { entry })
    }

    const temporary = `${root}.tmp-${process.pid}-${randomUUID()}`
    await mkdir(temporary, { recursive: true, mode: 0o700 })
    try {
      for (const file of files) {
        const target = containedPath(temporary, file.relativePath)
        await mkdir(dirname(target), { recursive: true, mode: 0o700 })
        await writeFile(target, file.bytes, { mode: 0o600 })
      }
      await rm(root, { recursive: true, force: true })
      await rename(temporary, root)
    } catch (error) {
      await rm(temporary, { recursive: true, force: true })
      if (error instanceof AppError) throw error
      throw new AppError('MODEL_QC_FAILED', { blockers: ['model bundle cannot be extracted'] })
    }
  }
}
