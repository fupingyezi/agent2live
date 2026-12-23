import type Database from 'better-sqlite3'
import {
  live2dLayerDocumentStateSchema,
  type FacialPartConfirmation,
  type Live2DFacialPartsView,
  type Live2DLayerDocumentState,
  type SaveFacialPartsInput
} from '@agent2live/contracts'
import { AppError } from '../../../platform/errors'
import type { AssetService } from '../../../platform/services/assets'
import type { Clock } from '../../../platform/services/clock'
import type { Live2DDocumentService } from '../documents'
import { analyzeFacialParts, facialBaseLayersFingerprint } from './facial-parts'
import { readSavedFacialGroups } from './facial-dependencies'

export interface FacialPartsServiceDeps {
  db: Database.Database
  clock: Clock
  documents: Pick<Live2DDocumentService, 'get'>
  assets: Pick<AssetService, 'openContent'>
}

/** 部件分组视图与确认保存：确认行只对相同基础层结构生效。 */
export class FacialPartsService {
  constructor(private readonly deps: FacialPartsServiceDeps) {}

  async view(documentId: string): Promise<Live2DFacialPartsView> {
    const state = this.requireState(documentId)
    const saved = readSavedFacialGroups(this.deps.db, documentId)
    const baseFingerprint = facialBaseLayersFingerprint(state)
    const valid = saved !== null && saved.baseFingerprint === baseFingerprint
    const inventory = await analyzeFacialParts({
      state,
      openContent: (assetId) => ({ bytes: this.deps.assets.openContent(assetId).bytes }),
      confirmation: valid ? saved.confirmation : null
    })
    return {
      parts: inventory,
      saved: valid,
      rowVersion: valid ? saved.rowVersion : null
    }
  }

  async save(documentId: string, input: SaveFacialPartsInput): Promise<Live2DFacialPartsView> {
    const state = this.requireState(documentId)
    const current = await this.view(documentId)
    if (
      input.expectedFingerprint !== undefined &&
      input.expectedFingerprint !== current.parts.baseFingerprint
    ) {
      throw new AppError('ROW_VERSION_CONFLICT', {
        resource: 'facialParts',
        expected: input.expectedFingerprint,
        actual: current.parts.baseFingerprint
      })
    }
    const confirmation: FacialPartConfirmation = {
      groups: input.groups,
      ...(input.protectedIds === undefined ? {} : { protectedIds: input.protectedIds }),
      ...(input.unresolvedIds === undefined ? {} : { unresolvedIds: input.unresolvedIds })
    }
    const inventory = await analyzeFacialParts({
      state,
      openContent: (assetId) => ({ bytes: this.deps.assets.openContent(assetId).bytes }),
      confirmation
    })
    if (inventory.blockers.some((blocker) => blocker.code === 'CONFIRMATION_INVALID')) {
      throw new AppError('REQUEST_INVALID', {
        reason: 'facial part confirmation contains unknown or duplicate layers'
      })
    }
    const existing = this.deps.db
      .prepare('select row_version from live2d_facial_part_groups where document_id = ?')
      .get(documentId) as { row_version: number } | undefined
    const rowVersion = existing === undefined ? 1 : existing.row_version + 1
    const now = this.deps.clock.now()
    this.deps.db
      .prepare(
        `insert into live2d_facial_part_groups
         (document_id, groups_json, protected_ids_json, unresolved_ids_json, base_fingerprint,
          row_version, created_at, updated_at)
         values (?, ?, ?, ?, ?, ?, ?, ?)
         on conflict(document_id) do update set
           groups_json = excluded.groups_json,
           protected_ids_json = excluded.protected_ids_json,
           unresolved_ids_json = excluded.unresolved_ids_json,
           base_fingerprint = excluded.base_fingerprint,
           row_version = excluded.row_version,
           updated_at = excluded.updated_at`
      )
      .run(
        documentId,
        JSON.stringify(input.groups),
        input.protectedIds === undefined ? null : JSON.stringify(input.protectedIds),
        input.unresolvedIds === undefined ? null : JSON.stringify(input.unresolvedIds),
        facialBaseLayersFingerprint(state),
        rowVersion,
        now,
        now
      )
    return this.view(documentId)
  }

  private requireState(documentId: string): Live2DLayerDocumentState {
    const document = this.deps.documents.get(documentId)
    if (document.kind !== 'layers') {
      throw new AppError('REQUEST_INVALID', { reason: 'facial parts require a layers document' })
    }
    const parsed = live2dLayerDocumentStateSchema.safeParse(document.state)
    if (!parsed.success) {
      throw new AppError('REQUEST_INVALID', { reason: 'layers document has no valid layer state' })
    }
    return parsed.data
  }
}
