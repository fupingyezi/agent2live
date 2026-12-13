import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import type Database from 'better-sqlite3'
import { hashCanonical, newId, sha256Hex } from '@agent2live/contracts'
import { AppError } from '../../../platform/errors'
import {
  DEFAULT_MODEL_ARCHIVE_LIMITS,
  ModelArchiveError,
  normalizeModelPath,
  readZipArchive,
  type ModelArchiveFile,
  type ModelArchiveLimits
} from './model-archive'
import { ModelBundleStore, type StoredModelBundle } from './model-bundle-store'
import {
  MODEL_CUBISM_CORE_VERSION,
  MODEL_RUNTIME_VERSION,
  modelBundleError,
  validateModelBundle,
  type ModelCapabilities,
  type ModelValidation
} from './validation'

export const MODEL_IMPORT_SCHEMA_VERSION = 'live2d-model-import/1'

export const MODEL_IMPORT_VALIDATION_SCHEMA_VERSION = 'live2d-model-import-validation/1'

export const MODEL_IMPORT_SOURCE_KIND = 'external_import'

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

export interface InspectedModelPackage {
  archiveSha256: string
  entry: string
  files: ModelArchiveFile[]
  manifestFiles: ModelImportFileEntry[]
  validation: ModelValidation
  stored: StoredModelBundle
  contentDigest: string
  importDir: string
  displayName: string
}

export interface ModelImportSessionDeps {
  bundles: ModelBundleStore
  importRoot: string
  limits?: Partial<ModelArchiveLimits>
  maxArchiveBytes?: number
}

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

export function modelImportError(error: ModelArchiveError): AppError {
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

export function asModelImportError(error: unknown): unknown {
  return error instanceof ModelArchiveError ? modelImportError(error) : error
}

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

export function manifestFiles(files: readonly ModelArchiveFile[]): ModelImportFileEntry[] {
  return files
    .map((file) => ({
      path: file.relativePath,
      size: file.bytes.byteLength,
      sha256: sha256Hex(file.bytes)
    }))
    .sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))
}

export function importValidationEvidence(
  validation: ModelValidation,
  entry: string
): ModelImportValidationEvidence {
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

export function modelDisplayName(entry: string): string {
  const file = entry.split('/').at(-1) ?? entry
  return file.replace(/\.model3?\.json$/i, '').replace(/\.[^.]+$/, '') || 'Imported model'
}

/**
 * Archive inspection is shared by Live2D and Pet owners. It validates before UI confirmation and
 * keeps extracted files in an owner-isolated directory; callers decide when the transaction is safe.
 */
export class ModelImportSessionService {
  private readonly limits: ModelArchiveLimits

  private readonly maxArchiveBytes: number

  constructor(private readonly deps: ModelImportSessionDeps) {
    this.limits = { ...DEFAULT_MODEL_ARCHIVE_LIMITS, ...deps.limits }
    this.maxArchiveBytes = deps.maxArchiveBytes ?? MODEL_IMPORT_MAX_ARCHIVE_BYTES
    mkdirSync(deps.importRoot, { recursive: true, mode: 0o700 })
  }

  inspect(bytes: Uint8Array, stagingId = newId('request')): InspectedModelPackage {
    if (bytes.byteLength === 0) {
      throw new AppError('MODEL_QC_FAILED', { blockers: ['archive is empty'] })
    }
    if (bytes.byteLength > this.maxArchiveBytes) {
      throw new AppError('PAYLOAD_TOO_LARGE', { limitBytes: this.maxArchiveBytes })
    }
    const importDir = join(this.deps.importRoot, stagingId)
    let files: ModelArchiveFile[]
    try {
      files = readZipArchive(bytes, this.limits)
    } catch (error) {
      throw asModelImportError(error)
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
      const entries = manifestFiles(files)
      const contentDigest = hashCanonical({
        entry,
        files: entries.map((file) => ({ path: file.path, sha256: file.sha256 }))
      })
      return {
        archiveSha256: sha256Hex(bytes),
        entry,
        files,
        manifestFiles: entries,
        validation,
        stored: this.deps.bundles.put(bytes),
        contentDigest,
        importDir,
        displayName: modelDisplayName(entry)
      }
    } catch (error) {
      this.finish(importDir)
      throw asModelImportError(error)
    }
  }

  ensureBundle(db: Database.Database, inspected: InspectedModelPackage, now: number): string {
    const existing = db
      .prepare('select id from model_bundles where sha256 = ?')
      .get(inspected.stored.sha256) as { id: string } | undefined
    if (existing) return existing.id
    const bundleId = newId('modelBundle')
    db.prepare(
      `insert into model_bundles (id, sha256, byte_size, storage_key, entry, created_at)
       values (?, ?, ?, ?, ?, ?)`
    ).run(
      bundleId,
      inspected.stored.sha256,
      inspected.stored.byteSize,
      inspected.stored.storageKey,
      inspected.entry,
      now
    )
    return bundleId
  }

  finish(importDir: string): void {
    rmSync(importDir, { recursive: true, force: true })
  }
}

export { MODEL_CUBISM_CORE_VERSION, MODEL_RUNTIME_VERSION }
