import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import type Database from 'better-sqlite3'
import { isId } from '@agent2live/contracts'
import { AppError } from '../../../platform/errors'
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

export interface ModelPreviewServiceDeps {
  db: Database.Database
  dataDir: string
  limits?: Partial<ModelArchiveLimits>
}

interface PreviewRow {
  id: string
  status: string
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

  constructor(private readonly deps: ModelPreviewServiceDeps) {
    this.bundles = new ModelBundleStore(deps.dataDir)
    this.limits = { ...DEFAULT_MODEL_ARCHIVE_LIMITS, ...deps.limits }
  }

  async get(buildId: string): Promise<ModelPreview> {
    if (!isId('modelBuild', buildId)) {
      throw new AppError('RESOURCE_NOT_FOUND', { resource: 'modelBuild' })
    }
    const row = this.deps.db
      .prepare(
        `select b.id, b.status, a.entry as entry, mb.storage_key as storage_key
         from model_builds b
         join model_artifacts a on a.model_build_id = b.id
         join model_bundles mb on mb.id = a.bundle_id
         where b.id = ?`
      )
      .get(buildId) as PreviewRow | undefined
    if (!row) {
      const build = this.deps.db.prepare('select id from model_builds where id = ?').get(buildId) as
        | { id: string }
        | undefined
      if (!build) throw new AppError('RESOURCE_NOT_FOUND', { resource: 'modelBuild' })
      throw new AppError('MODEL_ENTRY_NOT_FOUND', {})
    }
    if (!PREVIEWABLE_STATUSES.has(row.status)) {
      throw new AppError('REQUEST_INVALID', {
        reason: `build cannot be previewed from ${row.status}`
      })
    }

    const root = join(this.deps.dataDir, 'live2d-models', buildId)
    if (!existsSync(join(root, row.entry))) {
      await this.extract(row.storage_key, root, row.entry)
    }
    return { modelUrl: modelUrlFor(buildId, row.entry), entry: row.entry }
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
