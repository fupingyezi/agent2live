import type Database from 'better-sqlite3'
import {
  hashCanonical,
  newId,
  petModelImportResultSchema,
  sha256Hex,
  type PetModelImportResult
} from '@agent2live/contracts'
import { AppError } from '../../platform/errors'
import type { EventStore } from '../../platform/events/store'
import type { AuditService } from '../../platform/services/audit'
import type { Clock } from '../../platform/services/clock'
import { withEvents, type EventBuffer } from '../../platform/services/events-buffer'
import type { IdempotencyService } from '../../platform/services/idempotency'
import type { RequestIds } from '../../platform/services/request-ids'
import {
  asModelImportError,
  insertModelArtifact,
  MODEL_CUBISM_CORE_VERSION,
  MODEL_IMPORT_SCHEMA_VERSION,
  MODEL_RUNTIME_VERSION,
  type InspectedModelPackage,
  type ModelImportSessionService
} from '../live2d'

const PET_MODEL_IMPORT_SCHEMA_VERSION = 'pet-model-import/1'

export interface PetModelImportResponse extends PetModelImportResult {
  replayed: boolean
}

export interface PetModelImportServiceDeps {
  db: Database.Database
  clock: Clock
  audit: AuditService
  events: EventStore
  idempotency: IdempotencyService
  sessions: ModelImportSessionService
}

export class PetModelImportService {
  constructor(private readonly deps: PetModelImportServiceDeps) {}

  async importZip(bytes: Uint8Array, idempotencyKey: string, ids: RequestIds): Promise<PetModelImportResult> {
    const result = await this.importZipWithStatus(bytes, idempotencyKey, ids)
    return petModelImportResultSchema.parse({
      importId: result.importId,
      artifactId: result.artifactId,
      displayName: result.displayName,
      entry: result.entry,
      capabilities: result.capabilities
    })
  }

  async importZipWithStatus(
    bytes: Uint8Array,
    idempotencyKey: string,
    ids: RequestIds
  ): Promise<PetModelImportResponse> {
    if (bytes.byteLength === 0) {
      throw new AppError('MODEL_QC_FAILED', { blockers: ['archive is empty'] })
    }
    const result = this.deps.idempotency.run(
      'pet.modelImport',
      idempotencyKey,
      hashCanonical({
        schemaVersion: PET_MODEL_IMPORT_SCHEMA_VERSION,
        archiveSha256: sha256Hex(bytes)
      }),
      () => ({ status: 201, body: this.createImport(bytes, ids) })
    )
    return { ...(result.response.body as PetModelImportResult), replayed: result.replayed }
  }

  private createImport(bytes: Uint8Array, ids: RequestIds): PetModelImportResult {
    const inspected = this.deps.sessions.inspect(bytes, newId('request'))
    const importId = newId('petModelImport')
    const artifactId = newId('modelArtifact')
    const now = this.deps.clock.now()
    const manifest = {
      schemaVersion: MODEL_IMPORT_SCHEMA_VERSION,
      owner: 'pet',
      importId,
      archiveSha256: inspected.archiveSha256,
      entry: inspected.entry,
      files: inspected.manifestFiles,
      displayName: inspected.displayName,
      cubismCoreVersion: MODEL_CUBISM_CORE_VERSION,
      runtimeVersion: MODEL_RUNTIME_VERSION,
      validation: inspected.validation
    }

    try {
      this.persistImport({ importId, artifactId, inspected, manifest, now, ids })
    } catch (error) {
      this.deps.sessions.discard(inspected.importDir)
      throw asModelImportError(error)
    }

    return {
      importId,
      artifactId,
      displayName: inspected.displayName,
      entry: inspected.entry,
      capabilities: inspected.validation.capabilities
    }
  }

  private persistImport(input: {
    importId: string
    artifactId: string
    inspected: InspectedModelPackage
    manifest: Record<string, unknown>
    now: number
    ids: RequestIds
  }): void {
    withEvents(this.deps.db, this.deps.events, (events) => {
      const bundleId = this.ensureBundle(input.inspected, input.now)
      insertModelArtifact(this.deps.db, input.artifactId, {
        source: { kind: 'pet_model_import', id: input.importId },
        bundleId,
        entry: input.inspected.entry,
        contentDigest: input.inspected.contentDigest,
        mocVersion: input.inspected.validation.mocVersion,
        cubismCoreVersion: MODEL_CUBISM_CORE_VERSION,
        runtimeVersion: MODEL_RUNTIME_VERSION,
        capabilities: input.inspected.validation.capabilities
      })
      this.deps.db
        .prepare(
          `insert into pet_model_imports
           (id, artifact_id, status, created_at, display_name, manifest_json, updated_at)
           values (?, ?, 'validated', ?, ?, ?, ?)`
        )
        .run(
          input.importId,
          input.artifactId,
          input.now,
          input.inspected.displayName,
          JSON.stringify(input.manifest),
          input.now
        )
      this.appendImported(input, events)
    })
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

  private appendImported(
    input: {
      importId: string
      artifactId: string
      inspected: InspectedModelPackage
      ids: RequestIds
    },
    events: EventBuffer
  ): void {
    this.deps.audit.append({
      actor: { kind: 'local-user' },
      action: 'pet.model_imported',
      targetType: 'model_artifact',
      targetId: input.artifactId,
      outcome: 'success',
      requestId: input.ids.requestId,
      traceId: input.ids.traceId,
      metadata: {
        importId: input.importId,
        entry: input.inspected.entry,
        archiveSha256: input.inspected.archiveSha256,
        bundleSha256: input.inspected.stored.sha256,
        fileCount: input.inspected.files.length
      }
    })
    events.append({
      type: 'pet.model_imported',
      scopeKind: 'pet',
      scopeId: input.importId,
      payload: {
        importId: input.importId,
        artifactId: input.artifactId,
        displayName: input.inspected.displayName,
        entry: input.inspected.entry
      },
      requestId: input.ids.requestId,
      traceId: input.ids.traceId
    })
  }
}
